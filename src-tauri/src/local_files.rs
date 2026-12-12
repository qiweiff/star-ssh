use crate::models::{
    LocalFileEntry, LocalFileList, LocalFileListRequest, LocalFileWalkEntry, LocalFileWalkRequest,
};
use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

#[tauri::command]
pub(crate) fn local_file_list(request: LocalFileListRequest) -> Result<LocalFileList, String> {
    let path = request
        .path
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_local_path);
    let path = fs::canonicalize(&path).unwrap_or(path);
    let mut items = Vec::new();

    let entries = fs::read_dir(&path)
        .map_err(|error| format!("Could not read local folder {}: {error}", path.display()))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("Could not read local folder entry: {error}"))?;
        if let Some(item) = local_entry_from_dir_entry(entry)? {
            items.push(item);
        }
    }

    items.sort_by(|left, right| {
        let left_dir = left.kind == "directory";
        let right_dir = right.kind == "directory";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });

    Ok(LocalFileList {
        parent_path: path.parent().map(path_to_string),
        path: path_to_string(&path),
        items,
    })
}

#[tauri::command]
pub(crate) async fn local_file_walk(
    request: LocalFileWalkRequest,
) -> Result<Vec<LocalFileWalkEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || walk_local_paths(&request.paths))
        .await
        .map_err(|error| format!("Could not scan local files: {error}"))?
}

fn local_entry_from_dir_entry(entry: fs::DirEntry) -> Result<Option<LocalFileEntry>, String> {
    let metadata = entry
        .metadata()
        .map_err(|error| format!("Could not read local metadata: {error}"))?;
    let file_name = entry.file_name().to_string_lossy().to_string();
    if file_name.is_empty() {
        return Ok(None);
    }

    let kind = if metadata.is_dir() {
        "directory"
    } else if metadata.is_file() {
        "file"
    } else if metadata.file_type().is_symlink() {
        "symlink"
    } else {
        "other"
    };
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs());

    Ok(Some(LocalFileEntry {
        name: file_name,
        path: path_to_string(&entry.path()),
        kind: kind.to_string(),
        size: metadata.len(),
        modified_at,
    }))
}

fn default_local_path() -> PathBuf {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub(crate) fn walk_local_paths(paths: &[String]) -> Result<Vec<LocalFileWalkEntry>, String> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    for path in paths {
        let root = PathBuf::from(path);
        let metadata = fs::symlink_metadata(&root).map_err(|error| {
            format!("Could not read local path {}: {error}", root.display())
        })?;
        if metadata.is_symlink() {
            continue;
        }
        if metadata.is_dir() {
            let root_name = file_name_from_path(&root);
            walk_local_directory(&root, &root_name, &mut entries, &mut seen)?;
            continue;
        }
        push_local_file(&root, &file_name_from_path(&root), metadata.len(), &mut entries, &mut seen);
    }
    Ok(entries)
}

fn walk_local_directory(
    dir: &Path,
    relative: &str,
    entries: &mut Vec<LocalFileWalkEntry>,
    seen: &mut HashSet<String>,
) -> Result<(), String> {
    let children = fs::read_dir(dir)
        .map_err(|error| format!("Could not read local folder {}: {error}", dir.display()))?;
    for child in children {
        let child =
            child.map_err(|error| format!("Could not read local folder entry: {error}"))?;
        let path = child.path();
        let file_type = child
            .file_type()
            .map_err(|error| format!("Could not read local file type: {error}"))?;
        let name = file_name_from_path(&path);
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let relative_path = if relative.is_empty() {
            name.clone()
        } else {
            format!("{relative}/{name}")
        };
        if file_type.is_dir() {
            walk_local_directory(&path, &relative_path, entries, seen)?;
        } else if file_type.is_file() {
            let size = child
                .metadata()
                .map_err(|error| format!("Could not read local metadata: {error}"))?
                .len();
            push_local_file(&path, &relative_path, size, entries, seen);
        }
    }
    Ok(())
}

fn push_local_file(
    path: &Path,
    relative_path: &str,
    size: u64,
    entries: &mut Vec<LocalFileWalkEntry>,
    seen: &mut HashSet<String>,
) {
    let path = path_to_string(path);
    if !seen.insert(path.clone()) {
        return;
    }
    let name = relative_path
        .rsplit_once('/')
        .map(|(_, leaf)| leaf.to_string())
        .unwrap_or_else(|| relative_path.to_string());
    entries.push(LocalFileWalkEntry {
        path,
        relative_path: relative_path.to_string(),
        name,
        size,
    });
}

fn file_name_from_path(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path_to_string(path))
}

fn path_to_string(path: &Path) -> String {
    strip_windows_verbatim_prefix(&path.to_string_lossy())
}

fn strip_windows_verbatim_prefix(path: &str) -> String {
    if let Some(stripped) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{stripped}");
    }
    path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
}

#[cfg(test)]
mod tests {
    use super::walk_local_paths;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    #[test]
    fn expands_a_dropped_folder_into_nested_files() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("star-ssh-walk-{stamp}"));
        let photos = root.join("photos");
        let vacation = photos.join("vacation");
        fs::create_dir_all(&vacation).expect("create test folders");
        fs::write(vacation.join("a.jpg"), b"a").expect("write nested file");
        fs::write(photos.join("b.jpg"), b"bb").expect("write file");

        let entries =
            walk_local_paths(&[photos.to_string_lossy().to_string()]).expect("walk dropped folder");
        let _ = fs::remove_dir_all(&root);

        let mut relative: Vec<_> = entries
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        relative.sort();
        assert_eq!(relative, ["photos/b.jpg", "photos/vacation/a.jpg"]);
        assert_eq!(
            entries
                .iter()
                .find(|entry| entry.relative_path == "photos/b.jpg")
                .map(|entry| entry.size),
            Some(2)
        );
    }

    #[test]
    fn keeps_a_dropped_file_as_a_single_entry() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let file = std::env::temp_dir().join(format!("star-ssh-walk-file-{stamp}.txt"));
        fs::write(&file, b"hello").expect("write file");

        let entries = walk_local_paths(&[file.to_string_lossy().to_string()]).expect("walk file");
        let _ = fs::remove_file(&file);

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].relative_path, entries[0].name);
        assert_eq!(entries[0].size, 5);
    }
}
