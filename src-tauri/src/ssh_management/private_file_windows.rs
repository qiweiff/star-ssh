use std::{
    fs::{File, OpenOptions},
    io,
    mem::size_of,
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr,
};
use windows::Win32::{
    Foundation::{LocalFree, GENERIC_WRITE, HANDLE, HLOCAL},
    Security::{
        Authorization::{
            SetEntriesInAclW, SetSecurityInfo, EXPLICIT_ACCESS_W, SET_ACCESS, SE_FILE_OBJECT,
            TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
        },
        GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION, NO_INHERITANCE,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    },
    Storage::FileSystem::{FILE_ALL_ACCESS, WRITE_DAC},
    System::Threading::{GetCurrentProcess, OpenProcessToken},
};
use windows_core::PWSTR;

pub(super) fn configure_open_options(options: &mut OpenOptions) {
    options
        .access_mode(GENERIC_WRITE.0 | WRITE_DAC.0)
        .share_mode(0);
}

pub(super) fn restrict_to_current_user(file: &File) -> io::Result<()> {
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
