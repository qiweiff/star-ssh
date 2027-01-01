use serde::{de::DeserializeOwned, Serialize};
use std::{fs, io, io::Write, path::Path};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const MAX_FRAME_SIZE: usize = 256 * 1024;

pub(crate) async fn write_json_frame(
    stream: &mut (impl AsyncWrite + Unpin),
    value: &impl Serialize,
) -> Result<(), String> {
    let data = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if data.len() > MAX_FRAME_SIZE {
        return Err("Local SSH message is too large".to_string());
    }
    stream
        .write_u32(data.len() as u32)
        .await
        .map_err(|error| error.to_string())?;
    stream
        .write_all(&data)
        .await
        .map_err(|error| error.to_string())?;
    stream.flush().await.map_err(|error| error.to_string())
}

pub(crate) async fn read_json_frame<T: DeserializeOwned>(
    stream: &mut (impl AsyncRead + Unpin),
) -> Result<T, String> {
    let size = stream.read_u32().await.map_err(|error| error.to_string())? as usize;
    if size > MAX_FRAME_SIZE {
        return Err("Local SSH message is too large".to_string());
    }
    let mut data = vec![0; size];
    stream
        .read_exact(&mut data)
        .await
        .map_err(|error| error.to_string())?;
    serde_json::from_slice(&data).map_err(|error| error.to_string())
}

pub(crate) fn write_private_file(path: &Path, data: &[u8]) -> io::Result<()> {
    write_private_file_with(path, data, |temp| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(temp)
    })
}

pub(crate) fn write_private_file_with(
    path: &Path,
    data: &[u8],
    create: impl FnOnce(&Path) -> io::Result<fs::File>,
) -> io::Result<()> {
    let temp = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut file = create(&temp)?;
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}
