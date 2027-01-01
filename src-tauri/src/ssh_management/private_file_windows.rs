use std::{
    fs::{File, OpenOptions},
    io,
    mem::size_of,
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr,
};
use windows::Win32::{
    Foundation::{LocalFree, GENERIC_READ, GENERIC_WRITE, HANDLE, HLOCAL},
    Security::{
        Authorization::{
            SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, SET_ACCESS, SE_FILE_OBJECT,
            TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
        },
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION, NO_INHERITANCE,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ALL_ACCESS,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_READ, FILE_SHARE_WRITE, WRITE_DAC,
    },
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};
use windows_core::PWSTR;

pub(super) fn configure_open_options(options: &mut OpenOptions) {
    options
        .access_mode(GENERIC_WRITE.0 | WRITE_DAC.0)
        .share_mode(0);
}

pub(crate) fn create_private_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    configure_open_options(&mut options);
    let file = options.open(path)?;
    restrict_to_current_user(&file)?;
    Ok(file)
}

// Keep the gateway directory open without delete sharing during key setup. Only
// this child directory is app-managed; the data root itself may be redirected.
pub(crate) fn hold_gateway_directory(path: &Path) -> io::Result<File> {
    let directory = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0)
        // Renaming a staged key within the directory needs write sharing.
        .share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0)
        .open(path)?;
    let meta = directory.metadata()?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(io::Error::other("网关密钥目录不能是链接或重解析点"));
    }
    Ok(directory)
}

// Only update permissions on the gateway's own regular files. Keep the same handle
// for validation, key parsing and the ACL update, without following a final symlink.
pub(crate) fn open_gateway_key(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .access_mode(GENERIC_READ.0 | WRITE_DAC.0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .share_mode(FILE_SHARE_READ.0)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The file owns the handle and the output buffer lives through the call.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(io::Error::other)?;
    if info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        return Err(io::Error::other("网关私钥不能是链接或重解析点"));
    }
    Ok(file)
}

pub(crate) fn restrict_to_current_user(file: &File) -> io::Result<()> {
    let mut token = HANDLE::default();
    // The token and SID buffer stay alive until the ACL has been written.
    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(io::Error::other)?;
        let token = OwnedHandle::from_raw_handle(token.0);
        let token_handle = HANDLE(token.as_raw_handle());
        let mut length = 0;
        let _ = GetTokenInformation(token_handle, TokenUser, None, 0, &mut length);
        if length < size_of::<TOKEN_USER>() as u32 {
            return Err(io::Error::last_os_error());
        }
        let mut buffer = vec![0usize; (length as usize).div_ceil(size_of::<usize>())];
        GetTokenInformation(
            token_handle,
            TokenUser,
            Some(buffer.as_mut_ptr().cast()),
            length,
            &mut length,
        )
        .map_err(io::Error::other)?;
        let user = &*buffer.as_ptr().cast::<TOKEN_USER>();
        let entry = EXPLICIT_ACCESS_W {
            grfAccessPermissions: FILE_ALL_ACCESS.0,
            grfAccessMode: SET_ACCESS,
            grfInheritance: NO_INHERITANCE,
            Trustee: TRUSTEE_W {
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: PWSTR(user.User.Sid.0.cast()),
                ..Default::default()
            },
        };
        let mut acl = ptr::null_mut();
        SetEntriesInAclW(Some(&[entry]), None, &mut acl)
            .ok()
            .map_err(io::Error::other)?;
        let result = SetSecurityInfo(
            HANDLE(file.as_raw_handle()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(acl),
            None,
        );
        let _ = LocalFree(Some(HLOCAL(acl.cast())));
        result.ok().map_err(io::Error::other)
    }
}
