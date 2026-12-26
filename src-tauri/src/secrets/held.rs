//! The long-lived copy of the portable password.
//!
//! On Windows it sits in its own page, locked with `VirtualLock` so that it is
//! not written to the page file. If Windows refuses, the password stays in
//! ordinary memory for the session and `lock_refused` lets the UI say so.
//! Only this copy is covered: not the short-lived copies made to derive a key,
//! the text typed in the WebView, hibernation or crash dumps.
use zeroize::Zeroizing;

pub(super) enum HeldPassphrase {
    #[cfg(target_os = "windows")]
    Locked(win::LockedPage),
    Pageable(Zeroizing<String>),
}

impl HeldPassphrase {
    pub(super) fn new(passphrase: Zeroizing<String>) -> Self {
        #[cfg(target_os = "windows")]
        return Self::with_lock(passphrase, win::lock);
        #[cfg(not(target_os = "windows"))]
        Self::Pageable(passphrase)
    }

    #[cfg(target_os = "windows")]
    fn with_lock(
        passphrase: Zeroizing<String>,
        lock: impl FnOnce(*const std::ffi::c_void, usize) -> bool,
    ) -> Self {
        match win::LockedPage::new(passphrase.as_bytes(), lock) {
            Some(page) => Self::Locked(page),
            None => Self::Pageable(passphrase),
        }
    }

    /// A short-lived copy for deriving a key; wiped when the caller drops it.
    pub(super) fn copy(&self) -> Result<Zeroizing<String>, String> {
        match self {
            #[cfg(target_os = "windows")]
            Self::Locked(page) => std::str::from_utf8(page.bytes())
                .map(|text| Zeroizing::new(text.to_owned()))
                .map_err(|_| "the portable password in memory is damaged".to_string()),
            Self::Pageable(passphrase) => Ok(passphrase.clone()),
        }
    }

    pub(super) fn lock_refused(&self) -> bool {
        cfg!(target_os = "windows") && matches!(self, Self::Pageable(_))
    }
}

/// All unsafe code for the locked page. No failure here panics or aborts:
/// the process may be holding a VPN tunnel.
#[cfg(target_os = "windows")]
mod win {
    use std::ffi::c_void;
    use std::ptr::NonNull;
    use windows::Win32::System::Memory::{
        VirtualAlloc, VirtualFree, VirtualLock, VirtualUnlock, MEM_COMMIT, MEM_RELEASE,
        MEM_RESERVE, PAGE_READWRITE,
    };
    use zeroize::Zeroize;

    /// Owns whole pages from `VirtualAlloc`, so unlocking them cannot unlock
    /// anything else.
    pub(in crate::secrets) struct LockedPage {
        ptr: NonNull<u8>,
        len: usize,
    }

    // SAFETY: the pages belong to this value alone and are not tied to a thread.
    unsafe impl Send for LockedPage {}

    pub(super) fn lock(ptr: *const c_void, len: usize) -> bool {
        // SAFETY: VirtualLock checks the range itself, returns an error for a bad
        // one and never changes the contents.
        unsafe { VirtualLock(ptr, len) }.is_ok()
    }

    impl LockedPage {
        /// `None` if the pages cannot be allocated or `lock` refuses them. The
        /// secret is copied in only after the lock succeeds.
        pub(super) fn new(
            secret: &[u8],
            lock: impl FnOnce(*const c_void, usize) -> bool,
        ) -> Option<Self> {
            let len = secret.len();
            // SAFETY: a new private allocation; a null result is handled below.
            let raw = unsafe { VirtualAlloc(None, len, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) };
            let ptr = NonNull::new(raw.cast::<u8>())?;
            if !lock(raw, len) {
                // SAFETY: allocated above and not used anywhere else.
                let _ = unsafe { VirtualFree(raw, 0, MEM_RELEASE) };
                return None;
            }
            // SAFETY: the new allocation holds at least `len` writable bytes and
            // cannot overlap `secret`.
            unsafe { std::ptr::copy_nonoverlapping(secret.as_ptr(), ptr.as_ptr(), len) };
            Some(Self { ptr, len })
        }

        pub(super) fn bytes(&self) -> &[u8] {
            // SAFETY: `len` initialized bytes, valid until drop; writing needs `&mut self`.
            unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
        }
    }

    impl Drop for LockedPage {
        fn drop(&mut self) {
            let raw = self.ptr.as_ptr().cast::<c_void>();
            // SAFETY: the pages are still ours, and nothing uses them after this.
            unsafe {
                std::slice::from_raw_parts_mut(self.ptr.as_ptr(), self.len).zeroize();
                let _ = VirtualUnlock(raw, self.len);
                let _ = VirtualFree(raw, 0, MEM_RELEASE);
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::super::super::{seal_portable, unseal_portable};
        use super::super::HeldPassphrase;
        use super::*;
        use windows::Win32::System::ProcessStatus::{
            QueryWorkingSetEx, PSAPI_WORKING_SET_EX_INFORMATION,
        };
        use windows::Win32::System::Threading::GetCurrentProcess;
        use zeroize::Zeroizing;

        const PASSWORD: &str = "correct horse пароль staple";

        fn windows_reports_locked(ptr: *const u8) -> bool {
            let mut info = PSAPI_WORKING_SET_EX_INFORMATION {
                VirtualAddress: ptr as *mut c_void,
                ..Default::default()
            };
            // SAFETY: one entry of the size passed; Flags is a plain integer view.
            let flags = unsafe {
                QueryWorkingSetEx(
                    GetCurrentProcess(),
                    (&raw mut info).cast(),
                    size_of::<PSAPI_WORKING_SET_EX_INFORMATION>() as u32,
                )
                .unwrap();
                info.VirtualAttributes.Flags
            };
            // PSAPI_WORKING_SET_EX_BLOCK: bit 0 is Valid, bit 22 is Locked.
            flags & 1 == 1 && (flags >> 22) & 1 == 1
        }

        #[test]
        fn password_is_held_in_a_page_windows_reports_as_locked() {
            let held = HeldPassphrase::new(Zeroizing::new(PASSWORD.to_string()));
            assert!(!held.lock_refused());
            assert_eq!(held.copy().unwrap().as_str(), PASSWORD);
            let HeldPassphrase::Locked(page) = &held else {
                panic!("expected a locked page");
            };
            assert!(windows_reports_locked(page.bytes().as_ptr()));
        }

        #[test]
        fn refused_lock_never_receives_the_password() {
            let mut before_free = Vec::new();
            let page = LockedPage::new(PASSWORD.as_bytes(), |ptr, len| {
                // SAFETY: the page is committed and zeroed by Windows.
                before_free = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), len) }.to_vec();
                false
            });
            assert!(page.is_none());
            assert_eq!(before_free, vec![0; PASSWORD.len()]);
        }

        #[test]
        fn refused_lock_keeps_the_password_usable_for_the_session() {
            let held =
                HeldPassphrase::with_lock(Zeroizing::new(PASSWORD.to_string()), |_, _| false);
            assert!(held.lock_refused());
            // Every save takes a copy again; none of them needs a new prompt.
            for data in [b"first save".as_slice(), b"second save"] {
                let sealed = seal_portable(data, &held.copy().unwrap()).unwrap();
                assert_eq!(unseal_portable(&sealed, PASSWORD).unwrap(), data);
            }
        }
    }
}
