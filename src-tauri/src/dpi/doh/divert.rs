//! Small binding to the WinDivert 2.x DLL bundled beside the running winws2.
//! The library outlives every symbol and the handle. WinDivert supports
//! concurrent receive/send and shutdown from a separate thread.
use libloading::os::windows::{Library, LOAD_LIBRARY_SEARCH_SYSTEM32};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

type Handle = isize;
type Open = unsafe extern "system" fn(*const i8, i32, i16, u64) -> Handle;
type Recv = unsafe extern "system" fn(Handle, *mut u8, u32, *mut u32, *mut Address) -> i32;
type SendPacket =
    unsafe extern "system" fn(Handle, *const u8, u32, *mut u32, *const Address) -> i32;
type Checksums = unsafe extern "system" fn(*mut u8, u32, *mut Address, u64) -> i32;
type Shutdown = unsafe extern "system" fn(Handle, i32) -> i32;
type Close = unsafe extern "system" fn(Handle) -> i32;

// WINDIVERT_ADDRESS, network layer. Retain the interface/sub-interface
// indices and all metadata except the direction of a synthetic reply.
#[repr(C)]
pub(super) struct Address {
    timestamp: i64,
    flags: u32,
    reserved: u32,
    data: [u64; 8],
}
const _: () = assert!(std::mem::size_of::<Address>() == 80);
const OUTBOUND: u32 = 1 << 17;
pub(super) const FILTER: &std::ffi::CStr = c"outbound and !loopback and udp.DstPort == 53";

pub(super) struct Driver {
    _dll: Library,
    handle: Handle,
    recv: Recv,
    send: SendPacket,
    checksums: Checksums,
    shutdown: Shutdown,
    close: Close,
    stopping: AtomicBool,
}

impl Driver {
    pub(super) fn open(bin: &Path) -> Option<Self> {
        Self::open_filtered(bin, FILTER)
    }

    pub(super) fn open_filtered(bin: &Path, filter: &std::ffi::CStr) -> Option<Self> {
        if !bin.is_absolute() {
            return None;
        }
        // SAFETY: only the app resource path is accepted, never a channel
        // overlay or user path. Resolve every required export before opening.
        unsafe {
            let dll =
                Library::load_with_flags(bin.join("WinDivert.dll"), LOAD_LIBRARY_SEARCH_SYSTEM32)
                    .ok()?;
            let open = *dll.get::<Open>("WinDivertOpen").ok()?;
            let recv = *dll.get::<Recv>("WinDivertRecv").ok()?;
            let send = *dll.get::<SendPacket>("WinDivertSend").ok()?;
            let checksums = *dll.get::<Checksums>("WinDivertHelperCalcChecksums").ok()?;
            let shutdown = *dll.get::<Shutdown>("WinDivertShutdown").ok()?;
            let close = *dll.get::<Close>("WinDivertClose").ok()?;
            // NETWORK, above winws2. DNS can be the first user of the bundled driver.
            let handle = open(filter.as_ptr(), 0, 1000, 0);
            if handle == -1 || handle == 0 {
                return None;
            }
            Some(Self {
                _dll: dll,
                handle,
                recv,
                send,
                checksums,
                shutdown,
                close,
                stopping: AtomicBool::new(false),
            })
        }
    }

    pub(super) fn recv<'a>(&self, buf: &'a mut [u8]) -> Option<(&'a mut [u8], Address)> {
        if self.stopping.load(Ordering::Acquire) {
            return None;
        }
        let mut size = 0;
        let mut addr = Address {
            timestamp: 0,
            flags: 0,
            reserved: 0,
            data: [0; 8],
        };
        // SAFETY: synchronous, with the full writable buffer and one address.
        if unsafe {
            (self.recv)(
                self.handle,
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut size,
                &mut addr,
            )
        } == 0
        {
            return None;
        }
        Some((buf.get_mut(..size as usize)?, addr))
    }

    pub(super) fn send(&self, buf: &mut [u8], mut addr: Address, reply: bool) -> bool {
        let n = buf.len() as u32;
        // SAFETY: both calls are synchronous, and buf and addr are exclusive
        // to this request. The last Arc closes the handle after they return.
        unsafe {
            if reply {
                addr.flags &= !OUTBOUND;
                if (self.checksums)(buf.as_mut_ptr(), n, &mut addr, 0) == 0 {
                    return false;
                }
            }
            (self.send)(self.handle, buf.as_ptr(), n, std::ptr::null_mut(), &addr) != 0
        }
    }

    pub(super) fn shutdown(&self) -> bool {
        self.stopping.store(true, Ordering::Release);
        // SAFETY: BOTH unblocks a pending receive and prevents late sends.
        unsafe { (self.shutdown)(self.handle, 3) != 0 }
    }
}

impl Drop for Driver {
    fn drop(&mut self) {
        // SAFETY: the unique successful open is paired with exactly one close.
        unsafe {
            (self.close)(self.handle);
        }
    }
}

#[test]
fn both_bundled_libraries_accept_the_filter_without_installing_a_driver() {
    type Compile =
        unsafe extern "system" fn(*const i8, i32, *mut i8, u32, *mut *const i8, *mut u32) -> i32;
    for bin in ["bin", "bin-monkey"] {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("dpi")
            .join(bin)
            .join("WinDivert.dll");
        // SAFETY: the bundled 2.x helper accepts null optional outputs for syntax checks.
        unsafe {
            let dll = Library::load_with_flags(path, LOAD_LIBRARY_SEARCH_SYSTEM32).unwrap();
            let compile = dll.get::<Compile>("WinDivertHelperCompileFilter").unwrap();
            assert_ne!(
                compile(
                    FILTER.as_ptr(),
                    0,
                    std::ptr::null_mut(),
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut()
                ),
                0
            );
        }
    }
}
