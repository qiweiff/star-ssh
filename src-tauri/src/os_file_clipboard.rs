use crate::models::OsClipboardRequest;
use tauri::AppHandle;

#[cfg(windows)]
mod windows_impl {
    use crate::{
        models::{
            ConnectionConfig, FileTransferProgress, OsClipboardDownloadEvent, OsClipboardFile,
            OsClipboardRequest,
        },
        sftp_files,
    };
    use std::{
        fs,
        io::{self, Read as IoRead, Seek, SeekFrom, Write as IoWrite},
        os::windows::fs::OpenOptionsExt,
        path::Path,
        sync::{
            atomic::{AtomicIsize, Ordering},
            Arc, Condvar, Mutex,
        },
        thread,
        time::Duration,
    };
    use tauri::{AppHandle, Emitter};
    use uuid::Uuid;
    use windows::core::{implement, w, Error as WinError, HRESULT, Result as WinResult};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, S_FALSE, S_OK, WPARAM};
    use windows::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
    use windows::Win32::System::Com::{
        IAdviseSink, IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumFORMATETC_Impl,
        IEnumSTATDATA, ISequentialStream_Impl, IStream, IStream_Impl, STATSTG, STGTY_STREAM,
        STREAM_SEEK_CUR,
        STREAM_SEEK_END, STREAM_SEEK_SET, DATADIR_GET, DVASPECT_CONTENT, FORMATETC, STGMEDIUM,
        TYMED_HGLOBAL,
    };
    use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
    use windows::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
    };
    use windows::Win32::System::Ole::{OleInitialize, OleSetClipboard};

    const DV_E_FORMATETC: HRESULT = HRESULT(0x80040064_u32 as i32);
    const OLE_E_ADVISENOTSUPPORTED: HRESULT = HRESULT(0x80040003_u32 as i32);
    const E_NOTIMPL: HRESULT = HRESULT(0x80004001_u32 as i32);
    const E_FAIL: HRESULT = HRESULT(0x80004005_u32 as i32);
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, PostMessageW,
        RegisterClassExW, TranslateMessage, HWND_MESSAGE, MSG, WNDCLASSEXW, WS_OVERLAPPED,
    };

    const WM_SET_REMOTE_CLIPBOARD: u32 = 0x8000 + 37;
    const TYMED_ISTREAM: u32 = 4;
    const FD_ATTRIBUTES: u32 = 0x04;
    const FD_FILESIZE: u32 = 0x40;
    const FD_PROGRESSUI: u32 = 0x4000;
    const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
    const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
    static WORKER_HWND: AtomicIsize = AtomicIsize::new(0);
    static PENDING: Mutex<Option<PendingClipboard>> = Mutex::new(None);
    static DROP_EFFECT_FORMAT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
    static FILE_DESCRIPTOR_FORMAT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();
    static FILE_CONTENTS_FORMAT: std::sync::OnceLock<u16> = std::sync::OnceLock::new();

    #[derive(Clone)]
    struct PendingClipboard {
        app: AppHandle,
        connection: ConnectionConfig,
        files: Vec<OsClipboardFile>,
    }

    #[derive(Clone)]
    struct ClipEntry {
        relative_name: String,
        remote_path: String,
        is_directory: bool,
        size: u64,
    }

    struct ClipInner {
        pending: PendingClipboard,
        entries: Mutex<Option<Vec<ClipEntry>>>,
    }

    #[implement(IDataObject)]
    struct RemoteClip(Arc<ClipInner>);

    struct ClipboardFile {
        expected_size: u64,
        state: Mutex<DownloadState>,
        ready: Condvar,
    }

    struct DownloadState {
        file: fs::File,
        written: u64,
        status: DownloadStatus,
    }

    enum DownloadStatus {
        Downloading,
        Complete,
        Failed,
    }

    #[implement(IStream)]
    struct RemoteFileStream {
        file: Arc<ClipboardFile>,
        pos: Mutex<u64>,
    }

    #[implement(IEnumFORMATETC)]
    struct FormatEnum {
        items: Vec<FORMATETC>,
        index: Mutex<usize>,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct FileDescriptorW {
        dw_flags: u32,
        clsid: [u8; 16],
        sizel: [i32; 2],
        pointl: [i32; 2],
        dw_file_attributes: u32,
        ft_creation: u64,
        ft_last_access: u64,
        ft_last_write: u64,
        n_file_size_high: u32,
        n_file_size_low: u32,
        c_file_name: [u16; 260],
    }

    pub(super) fn copy_remote_files(app: AppHandle, request: OsClipboardRequest) -> Result<(), String> {
        if request.files.is_empty() {
            return Err("没有可复制的文件".to_string());
        }
        ensure_worker()?;
        {
            let mut pending = PENDING
                .lock()
                .map_err(|_| "Clipboard state is unavailable".to_string())?;
            *pending = Some(PendingClipboard {
                app,
                connection: request.connection,
                files: request.files,
            });
        }
        let hwnd = HWND(WORKER_HWND.load(Ordering::SeqCst) as *mut core::ffi::c_void);
        unsafe {
            PostMessageW(Some(hwnd), WM_SET_REMOTE_CLIPBOARD, WPARAM(0), LPARAM(0))
                .map_err(|error| format!("Could not update clipboard: {error}"))?;
        }
        Ok(())
    }

    fn ensure_worker() -> Result<(), String> {
        static START: std::sync::Once = std::sync::Once::new();
        START.call_once(|| {
            thread::spawn(clipboard_thread);
        });
        for _ in 0..200 {
            if WORKER_HWND.load(Ordering::SeqCst) != 0 {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(10));
        }
        Err("Clipboard worker did not start".to_string())
    }

    fn clipboard_thread() {
        unsafe {
            let _ = OleInitialize(None);
            let class_name = w!("StarSshClipboardHost");
            let class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                lpfnWndProc: Some(wndproc),
                lpszClassName: class_name,
                ..Default::default()
            };
            let _ = RegisterClassExW(&class);
            let hwnd = CreateWindowExW(
                Default::default(),
                class_name,
                w!(""),
                WS_OVERLAPPED,
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
            .expect("clipboard host window");
            WORKER_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
            let mut message = MSG::default();
            while GetMessageW(&mut message, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_SET_REMOTE_CLIPBOARD {
            let _ = set_ole_clipboard();
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn drop_effect_format() -> u16 {
        *DROP_EFFECT_FORMAT.get_or_init(|| unsafe { RegisterClipboardFormatW(w!("Preferred DropEffect")) as u16 })
    }

    fn file_descriptor_format() -> u16 {
        *FILE_DESCRIPTOR_FORMAT.get_or_init(|| unsafe { RegisterClipboardFormatW(w!("FileGroupDescriptorW")) as u16 })
    }

    fn file_contents_format() -> u16 {
        *FILE_CONTENTS_FORMAT.get_or_init(|| unsafe { RegisterClipboardFormatW(w!("FileContents")) as u16 })
    }

    fn formatetc(cf_format: u16, tymed: u32) -> FORMATETC {
        FORMATETC {
            cfFormat: cf_format,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed,
        }
    }

    fn set_ole_clipboard() -> Result<(), String> {
        let pending = PENDING
            .lock()
            .map_err(|_| "Clipboard state is unavailable".to_string())?
            .take();
        let Some(pending) = pending else {
            return Ok(());
        };
        let data: IDataObject = RemoteClip(Arc::new(ClipInner {
            pending,
            entries: Mutex::new(None),
        }))
        .into();
        unsafe {
            OleSetClipboard(Some(&data)).map_err(|error| format!("Could not set clipboard: {error}"))?;
        }
        Ok(())
    }

    fn format_matches(format: &FORMATETC, cf_format: u16, tymed_mask: u32) -> bool {
        format.cfFormat == cf_format
            && (format.tymed == 0 || format.tymed & tymed_mask != 0)
            && (format.dwAspect == 0 || format.dwAspect == DVASPECT_CONTENT.0)
    }

    impl IDataObject_Impl for RemoteClip_Impl {
        fn GetData(&self, pformatetcin: *const FORMATETC) -> WinResult<STGMEDIUM> {
            let format = unsafe { pformatetcin.as_ref() }.ok_or(WinError::from(DV_E_FORMATETC))?;
            if format_matches(format, drop_effect_format(), TYMED_HGLOBAL.0 as u32) {
                return stgmedium_from_handle(alloc_u32(1)?);
            }
            if format_matches(format, file_descriptor_format(), TYMED_HGLOBAL.0 as u32) {
                let entries = self.0.ensure_entries().map_err(|_| WinError::from(E_FAIL))?;
                return stgmedium_from_handle(
                    build_file_group_descriptor(&entries).map_err(|_| WinError::from(E_FAIL))?,
                );
            }
            if format_matches(format, file_contents_format(), TYMED_ISTREAM) {
                let entries = self.0.ensure_entries().map_err(|_| WinError::from(E_FAIL))?;
                let index = format.lindex;
                if index < 0 {
                    return Err(WinError::from(DV_E_FORMATETC));
                }
                let entry = entries
                    .get(index as usize)
                    .cloned()
                    .ok_or(WinError::from(DV_E_FORMATETC))?;
                if entry.is_directory {
                    return Err(WinError::from(DV_E_FORMATETC));
                }
                return stgmedium_from_stream(start_content_stream(&self.0.pending, entry)?);
            }
            Err(WinError::from(DV_E_FORMATETC))
        }

        fn GetDataHere(&self, _pformatetc: *const FORMATETC, _pmedium: *mut STGMEDIUM) -> WinResult<()> {
            Err(WinError::from(E_NOTIMPL))
        }

        fn QueryGetData(&self, pformatetc: *const FORMATETC) -> HRESULT {
            let Some(format) = (unsafe { pformatetc.as_ref() }) else {
                return DV_E_FORMATETC;
            };
            if format_matches(format, drop_effect_format(), TYMED_HGLOBAL.0 as u32)
                || format_matches(format, file_descriptor_format(), TYMED_HGLOBAL.0 as u32)
                || format_matches(format, file_contents_format(), TYMED_ISTREAM)
            {
                S_OK
            } else {
                DV_E_FORMATETC
            }
        }

        fn GetCanonicalFormatEtc(
            &self,
            pformatecin: *const FORMATETC,
            pformatetcout: *mut FORMATETC,
        ) -> HRESULT {
            if pformatetcout.is_null() {
                return DV_E_FORMATETC;
            }
            unsafe {
                if let Some(input) = pformatecin.as_ref() {
                    *pformatetcout = *input;
                    (*pformatetcout).ptd = std::ptr::null_mut();
                }
            }
            S_OK
        }

        fn SetData(
            &self,
            _pformatetc: *const FORMATETC,
            _pmedium: *const STGMEDIUM,
            _frelease: windows::core::BOOL,
        ) -> WinResult<()> {
            Err(WinError::from(E_NOTIMPL))
        }

        fn EnumFormatEtc(&self, dwdirection: u32) -> WinResult<IEnumFORMATETC> {
            if dwdirection != DATADIR_GET.0 as u32 {
                return Err(WinError::from(E_NOTIMPL));
            }
            Ok(FormatEnum {
                items: vec![
                    formatetc(file_descriptor_format(), TYMED_HGLOBAL.0 as u32),
                    formatetc(file_contents_format(), TYMED_ISTREAM),
                    formatetc(drop_effect_format(), TYMED_HGLOBAL.0 as u32),
                ],
                index: Mutex::new(0),
            }
            .into())
        }

        fn DAdvise(
            &self,
            _pformatetc: *const FORMATETC,
            _advf: u32,
            _padvsink: windows_core::Ref<'_, IAdviseSink>,
        ) -> WinResult<u32> {
            Err(WinError::from(OLE_E_ADVISENOTSUPPORTED))
        }

        fn DUnadvise(&self, _dwconnection: u32) -> WinResult<()> {
            Err(WinError::from(OLE_E_ADVISENOTSUPPORTED))
        }

        fn EnumDAdvise(&self) -> WinResult<IEnumSTATDATA> {
            Err(WinError::from(OLE_E_ADVISENOTSUPPORTED))
        }
    }

    impl IEnumFORMATETC_Impl for FormatEnum_Impl {
        fn Next(
            &self,
            celt: u32,
            rgelt: *mut FORMATETC,
            pceltfetched: *mut u32,
        ) -> HRESULT {
            if rgelt.is_null() {
                return DV_E_FORMATETC;
            }
            let Ok(mut index) = self.index.lock() else {
                return E_FAIL;
            };
            let mut copied = 0u32;
            while copied < celt && *index < self.items.len() {
                unsafe {
                    *rgelt.add(copied as usize) = self.items[*index];
                }
                *index += 1;
                copied += 1;
            }
            if !pceltfetched.is_null() {
                unsafe {
                    *pceltfetched = copied;
                }
            }
            if copied == celt {
                S_OK
            } else {
                S_FALSE
            }
        }

        fn Skip(&self, celt: u32) -> WinResult<()> {
            let mut index = self.index.lock().map_err(|_| WinError::from(E_FAIL))?;
            *index = (*index + celt as usize).min(self.items.len());
            if *index < self.items.len() {
                Ok(())
            } else {
                Err(WinError::from(S_FALSE))
            }
        }

        fn Reset(&self) -> WinResult<()> {
            if let Ok(mut index) = self.index.lock() {
                *index = 0;
                Ok(())
            } else {
                Err(WinError::from(E_FAIL))
            }
        }

        fn Clone(&self) -> WinResult<IEnumFORMATETC> {
            let index = *self.index.lock().map_err(|_| WinError::from(E_FAIL))?;
            Ok(FormatEnum {
                items: self.items.clone(),
                index: Mutex::new(index),
            }
            .into())
        }
    }

    impl ClipInner {
        fn ensure_entries(&self) -> Result<Vec<ClipEntry>, String> {
            if let Ok(guard) = self.entries.lock() {
                if let Some(entries) = guard.as_ref() {
                    return Ok(entries.clone());
                }
            }
            let entries = expand_clipboard_entries(&self.pending)?;
            if let Ok(mut guard) = self.entries.lock() {
                *guard = Some(entries.clone());
            }
            Ok(entries)
        }
    }

    fn stgmedium_from_handle(handle: windows::Win32::Foundation::HANDLE) -> WinResult<STGMEDIUM> {
        let mut medium = STGMEDIUM::default();
        medium.tymed = TYMED_HGLOBAL.0 as u32;
        medium.u.hGlobal = windows::Win32::Foundation::HGLOBAL(handle.0);
        Ok(medium)
    }

    fn stgmedium_from_stream(stream: IStream) -> WinResult<STGMEDIUM> {
        let mut medium = STGMEDIUM::default();
        medium.tymed = TYMED_ISTREAM;
        medium.u.pstm = std::mem::ManuallyDrop::new(Some(stream));
        Ok(medium)
    }

    fn alloc_u32(value: u32) -> WinResult<windows::Win32::Foundation::HANDLE> {
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, std::mem::size_of::<u32>())?;
            let pointer = GlobalLock(memory);
            if pointer.is_null() {
                return Err(WinError::from_win32());
            }
            std::ptr::write(pointer.cast::<u32>(), value);
            let _ = GlobalUnlock(memory);
            Ok(windows::Win32::Foundation::HANDLE(memory.0 as _))
        }
    }

    fn expand_clipboard_entries(pending: &PendingClipboard) -> Result<Vec<ClipEntry>, String> {
        let mut entries = Vec::new();
        for file in &pending.files {
            push_clipboard_entry(
                &mut entries,
                &pending.connection,
                &file.name,
                &file.path,
                file.is_directory,
                file.size,
            )?;
        }
        Ok(entries)
    }

    fn push_clipboard_entry(
        entries: &mut Vec<ClipEntry>,
        connection: &ConnectionConfig,
        relative_name: &str,
        remote_path: &str,
        is_directory: bool,
        size: u64,
    ) -> Result<(), String> {
        entries.push(ClipEntry {
            relative_name: relative_name.replace('/', "\\"),
            remote_path: remote_path.to_string(),
            is_directory,
            size,
        });
        if !is_directory {
            return Ok(());
        }
        let listed = sftp_files::file_list(connection, remote_path)?;
        for child in listed.items {
            let child_relative = format!("{}\\{}", relative_name, child.name);
            push_clipboard_entry(
                entries,
                connection,
                &child_relative,
                &child.path,
                child.kind == "directory",
                child.size,
            )?;
        }
        Ok(())
    }

    fn start_content_stream(pending: &PendingClipboard, entry: ClipEntry) -> WinResult<IStream> {
        let directory = std::env::temp_dir().join("star-ssh-clipboard");
        let path = directory.join(Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).map_err(|_| WinError::from(E_FAIL))?;
        let file =
            Arc::new(ClipboardFile::create(&path, entry.size).map_err(|_| WinError::from(E_FAIL))?);
        // The COM streams own the cache. Releasing the last clone cancels its download.
        let consumer = Arc::downgrade(&file);
        let pending = pending.clone();
        thread::spawn(move || {
            let id = Uuid::new_v4().to_string();
            let notify = |status, error| {
                emit_download_event(
                    &pending.app,
                    &id,
                    &entry.relative_name,
                    &entry.remote_path,
                    status,
                    error,
                )
            };
            notify("started", None);
            let active_streams = consumer.clone();
            let download = sftp_files::stream_file(
                &pending.connection,
                &entry.remote_path,
                |bytes| {
                    let file = consumer.upgrade().ok_or("Transfer cancelled")?;
                    let transferred_bytes = file.append(bytes).map_err(|e| e.to_string())?;
                    let _ = pending.app.emit(
                        "file-transfer-progress",
                        FileTransferProgress {
                            task_id: id.clone(),
                            transferred_bytes,
                            total_bytes: entry.size.max(transferred_bytes),
                            phase: "transferring".into(),
                        },
                    );
                    Ok(())
                },
                move || active_streams.strong_count() == 0,
            );
            if let Some(file) = consumer.upgrade() {
                file.finish(download.is_ok());
            }
            match download {
                Ok(()) => notify("completed", None),
                Err(error) => notify("failed", Some(error)),
            }
        });
        Ok(RemoteFileStream {
            file,
            pos: Mutex::new(0),
        }
        .into())
    }

    impl IStream_Impl for RemoteFileStream_Impl {
        fn Seek(
            &self,
            dlibmove: i64,
            dworigin: windows::Win32::System::Com::STREAM_SEEK,
            plibnewposition: *mut u64,
        ) -> WinResult<()> {
            let mut pos = self.pos.lock().map_err(|_| WinError::from(E_FAIL))?;
            let size = self.file.size();
            let next = match dworigin {
                STREAM_SEEK_SET => dlibmove,
                STREAM_SEEK_CUR => *pos as i64 + dlibmove,
                STREAM_SEEK_END => size as i64 + dlibmove,
                _ => return Err(WinError::from(E_FAIL)),
            };
            if next < 0 {
                return Err(WinError::from(E_FAIL));
            }
            *pos = next as u64;
            if !plibnewposition.is_null() {
                unsafe {
                    *plibnewposition = *pos;
                }
            }
            Ok(())
        }

        fn SetSize(&self, _libnewsize: u64) -> WinResult<()> {
            Err(WinError::from(E_NOTIMPL))
        }

        fn CopyTo(
            &self,
            pstm: windows_core::Ref<'_, IStream>,
            cb: u64,
            pcbread: *mut u64,
            pcbwritten: *mut u64,
        ) -> WinResult<()> {
            let dest = pstm.ok()?;
            let mut buffer = vec![0u8; 64 * 1024];
            let mut total_read = 0u64;
            let mut total_written = 0u64;
            while total_read < cb {
                let chunk = ((cb - total_read) as usize).min(buffer.len());
                let read = self.read_into(&mut buffer[..chunk])?;
                if read == 0 {
                    break;
                }
                let mut written = 0u32;
                unsafe {
                    dest.Write(buffer.as_ptr().cast(), read, Some(&mut written))
                        .ok()?;
                }
                total_read += u64::from(read);
                total_written += u64::from(written);
            }
            if !pcbread.is_null() {
                unsafe {
                    *pcbread = total_read;
                }
            }
            if !pcbwritten.is_null() {
                unsafe {
                    *pcbwritten = total_written;
                }
            }
            Ok(())
        }

        fn Commit(&self, _grfcommitflags: &windows::Win32::System::Com::STGC) -> WinResult<()> {
            Ok(())
        }

        fn Revert(&self) -> WinResult<()> {
            Ok(())
        }

        fn LockRegion(
            &self,
            _liboffset: u64,
            _cb: u64,
            _dwlocktype: &windows::Win32::System::Com::LOCKTYPE,
        ) -> WinResult<()> {
            Err(WinError::from(E_NOTIMPL))
        }

        fn UnlockRegion(&self, _liboffset: u64, _cb: u64, _dwlocktype: u32) -> WinResult<()> {
            Err(WinError::from(E_NOTIMPL))
        }

        fn Stat(
            &self,
            pstatstg: *mut STATSTG,
            _grfstatflag: &windows::Win32::System::Com::STATFLAG,
        ) -> WinResult<()> {
            if pstatstg.is_null() {
                return Err(WinError::from(E_FAIL));
            }
            unsafe {
                *pstatstg = STATSTG::default();
                (*pstatstg).cbSize = self.file.size();
                (*pstatstg).r#type = STGTY_STREAM.0 as u32;
            }
            Ok(())
        }

        fn Clone(&self) -> WinResult<IStream> {
            let pos = *self.pos.lock().map_err(|_| WinError::from(E_FAIL))?;
            Ok(RemoteFileStream {
                file: Arc::clone(&self.file),
                pos: Mutex::new(pos),
            }
            .into())
        }
    }

    impl ISequentialStream_Impl for RemoteFileStream_Impl {
        fn Read(&self, pv: *mut core::ffi::c_void, cb: u32, pcbread: *mut u32) -> HRESULT {
            if !pcbread.is_null() {
                unsafe {
                    *pcbread = 0;
                }
            }
            if cb == 0 {
                return S_OK;
            }
            if pv.is_null() {
                return E_FAIL;
            }
            let dest = unsafe { std::slice::from_raw_parts_mut(pv.cast::<u8>(), cb as usize) };
            match self.read_into(dest) {
                Ok(copied) => {
                    if !pcbread.is_null() {
                        unsafe {
                            *pcbread = copied;
                        }
                    }
                    if copied == cb {
                        S_OK
                    } else {
                        S_FALSE
                    }
                }
                Err(error) => error.code(),
            }
        }

        fn Write(
            &self,
            _pv: *const core::ffi::c_void,
            _cb: u32,
            _pcbwritten: *mut u32,
        ) -> HRESULT {
            E_NOTIMPL
        }
    }

    impl RemoteFileStream_Impl {
        fn read_into(&self, dest: &mut [u8]) -> WinResult<u32> {
            let mut pos = self.pos.lock().map_err(|_| WinError::from(E_FAIL))?;
            let count = self.file.read_at(*pos, dest)?;
            *pos += u64::from(count);
            Ok(count)
        }
    }

    impl ClipboardFile {
        fn create(path: &Path, expected_size: u64) -> io::Result<Self> {
            let file = fs::OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .share_mode(0)
                .custom_flags(FILE_FLAG_DELETE_ON_CLOSE.0)
                .open(path)?;
            Ok(Self {
                expected_size,
                state: Mutex::new(DownloadState {
                    file,
                    written: 0,
                    status: DownloadStatus::Downloading,
                }),
                ready: Condvar::new(),
            })
        }

        fn append(&self, bytes: &[u8]) -> io::Result<u64> {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.file.seek(SeekFrom::End(0))?;
            state.file.write_all(bytes)?;
            state.written += bytes.len() as u64;
            self.ready.notify_all();
            Ok(state.written)
        }

        fn finish(&self, succeeded: bool) {
            let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            state.status = if succeeded {
                DownloadStatus::Complete
            } else {
                DownloadStatus::Failed
            };
            self.ready.notify_all();
        }

        fn size(&self) -> u64 {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match state.status {
                DownloadStatus::Downloading => self.expected_size.max(state.written),
                _ => state.written,
            }
        }

        fn read_at(&self, pos: u64, dest: &mut [u8]) -> WinResult<u32> {
            if dest.is_empty() {
                return Ok(0);
            }
            let end = pos.saturating_add(dest.len() as u64);
            let state = self.state.lock().map_err(|_| WinError::from(E_FAIL))?;
            let mut state = self
                .ready
                .wait_while(state, |s| {
                    // Let the download confirm EOF before Explorer releases its last stream.
                    let awaiting_eof = end == s.written && end >= self.expected_size;
                    matches!(s.status, DownloadStatus::Downloading)
                        && (s.written < end || awaiting_eof)
                })
                .map_err(|_| WinError::from(E_FAIL))?;
            if matches!(state.status, DownloadStatus::Failed) {
                return Err(WinError::from(E_FAIL));
            }
            let count = state.written.saturating_sub(pos).min(dest.len() as u64) as usize;
            if count == 0 {
                return Ok(0);
            }
            state
                .file
                .seek(SeekFrom::Start(pos))
                .map_err(|_| WinError::from(E_FAIL))?;
            state
                .file
                .read_exact(&mut dest[..count])
                .map_err(|_| WinError::from(E_FAIL))?;
            Ok(count as u32)
        }
    }

    fn build_file_group_descriptor(entries: &[ClipEntry]) -> Result<windows::Win32::Foundation::HANDLE, String> {
        let header = std::mem::size_of::<u32>();
        let item_size = std::mem::size_of::<FileDescriptorW>();
        let bytes = header + item_size * entries.len();
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes)
                .map_err(|error| format!("Could not allocate clipboard memory: {error}"))?;
            let pointer = GlobalLock(memory);
            if pointer.is_null() {
                return Err("Could not lock clipboard memory".to_string());
            }
            std::ptr::write(pointer.cast::<u32>(), entries.len() as u32);
            let descriptor_ptr = pointer.cast::<u8>().add(header).cast::<FileDescriptorW>();
            for (index, entry) in entries.iter().enumerate() {
                let mut descriptor = FileDescriptorW {
                    dw_flags: FD_ATTRIBUTES | FD_FILESIZE | FD_PROGRESSUI,
                    clsid: [0; 16],
                    sizel: [0; 2],
                    pointl: [0; 2],
                    dw_file_attributes: if entry.is_directory {
                        FILE_ATTRIBUTE_DIRECTORY
                    } else {
                        FILE_ATTRIBUTE_NORMAL
                    },
                    ft_creation: 0,
                    ft_last_access: 0,
                    ft_last_write: 0,
                    n_file_size_high: (entry.size >> 32) as u32,
                    n_file_size_low: entry.size as u32,
                    c_file_name: [0; 260],
                };
                let wide: Vec<u16> = entry.relative_name.encode_utf16().take(259).collect();
                descriptor.c_file_name[..wide.len()].copy_from_slice(&wide);
                std::ptr::write(descriptor_ptr.add(index), descriptor);
            }
            let _ = GlobalUnlock(memory);
            Ok(windows::Win32::Foundation::HANDLE(memory.0 as _))
        }
    }

    fn emit_download_event(
        app: &AppHandle,
        task_id: &str,
        name: &str,
        source_path: &str,
        status: &str,
        error: Option<String>,
    ) {
        let _ = app.emit(
            "os-clipboard-download",
            OsClipboardDownloadEvent {
                task_id: task_id.to_string(),
                name: name.to_string(),
                source_path: source_path.to_string(),
                status: status.to_string(),
                error,
            },
        );
    }

    #[cfg(test)]
    mod stream_tests {
        use super::*;
        use std::sync::mpsc;

        fn stream(file: &Arc<ClipboardFile>) -> IStream {
            RemoteFileStream {
                file: Arc::clone(file),
                pos: Mutex::new(0),
            }
            .into()
        }

        fn read(stream: &IStream, buffer: &mut [u8]) -> (HRESULT, u32) {
            let mut count = 0;
            let result = unsafe {
                stream.Read(
                    buffer.as_mut_ptr().cast(),
                    buffer.len() as u32,
                    Some(&mut count),
                )
            };
            (result, count)
        }

        #[test]
        fn explorer_reads_available_ranges_then_seeks_and_clones_the_completed_stream() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("cache");
            let file = Arc::new(ClipboardFile::create(&path, 6).unwrap());
            let reader = Arc::clone(&file);
            let (started, waiting) = mpsc::channel();
            let (progress, received) = mpsc::channel();
            let worker = thread::spawn(move || {
                let stream = stream(&reader);
                started.send(()).unwrap();
                let mut first = [0; 3];
                progress.send((read(&stream, &mut first), first)).unwrap();
                let copy = unsafe { stream.Clone().unwrap() };
                unsafe { stream.Seek(0, STREAM_SEEK_SET, None).unwrap() };
                let mut all = [0; 8];
                assert_eq!(read(&stream, &mut all), (S_FALSE, 6));
                assert_eq!(&all[..6], b"abcdef");
                assert_eq!(read(&copy, &mut first), (S_OK, 3));
                assert_eq!(&first, b"def");
                assert_eq!(read(&copy, &mut first), (S_FALSE, 0));
            });
            waiting.recv_timeout(Duration::from_secs(5)).unwrap();
            file.append(b"a").unwrap();
            assert!(matches!(
                received.recv_timeout(Duration::from_millis(30)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ));
            file.append(b"bc").unwrap();
            assert_eq!(
                received.recv_timeout(Duration::from_secs(5)).unwrap(),
                ((S_OK, 3), *b"abc")
            );
            file.append(b"def").unwrap();
            file.finish(true);
            worker.join().unwrap();
            drop(file);
            assert!(!path.exists());
        }

        #[test]
        fn failed_downloads_wake_readers_and_empty_downloads_report_eof() {
            let dir = tempfile::tempdir().unwrap();
            let file = Arc::new(ClipboardFile::create(&dir.path().join("failed"), 8).unwrap());
            let reader = Arc::clone(&file);
            let (done, received) = mpsc::channel();
            let worker = thread::spawn(move || {
                done.send(read(&stream(&reader), &mut [0; 8])).unwrap();
            });
            file.append(b"part").unwrap();
            file.finish(false);
            assert_eq!(
                received.recv_timeout(Duration::from_secs(5)).unwrap(),
                (E_FAIL, 0)
            );
            worker.join().unwrap();
            let empty = Arc::new(ClipboardFile::create(&dir.path().join("empty"), 8).unwrap());
            empty.finish(true);
            assert_eq!(empty.size(), 0);
            assert_eq!(read(&stream(&empty), &mut [0; 8]), (S_FALSE, 0));
        }
    }
}

#[cfg(windows)]
#[tauri::command]
pub(crate) fn copy_remote_files_to_os_clipboard(
    app: AppHandle,
    request: OsClipboardRequest,
) -> Result<(), String> {
    windows_impl::copy_remote_files(app, request)
}

#[cfg(not(windows))]
#[tauri::command]
pub(crate) fn copy_remote_files_to_os_clipboard(
    _app: AppHandle,
    _request: OsClipboardRequest,
) -> Result<(), String> {
    Err("在桌面或文件夹中粘贴下载目前仅支持 Windows".to_string())
}
