//! Windows: the worker was started shut in (`start::windows`). It makes sure
//! of it, so that started any other way it decodes nothing.

use std::ffi::{OsStr, c_void};

use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    Security::{
        GetTokenInformation, TOKEN_GROUPS, TOKEN_INFORMATION_CLASS, TOKEN_QUERY, TokenCapabilities,
        TokenIsAppContainer, TokenSecurityAttributes,
    },
    System::{
        Diagnostics::Debug::{
            SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SEM_NOOPENFILEERRORBOX, SetErrorMode,
        },
        JobObjects::{
            JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_PROCESS_MEMORY,
            JOB_OBJECT_LIMIT_PROCESS_TIME, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, QueryInformationJobObject,
        },
        LibraryLoader::{GetProcAddress, LoadLibraryW},
        Registry::{HKEY_CURRENT_USER, KEY_READ, RegCloseKey, RegOpenKeyExW},
        Threading::{
            GetCurrentProcess, GetProcessMitigationPolicy, OpenProcess, OpenProcessToken,
            PROCESS_QUERY_INFORMATION, PROCESS_VM_READ, ProcessSystemCallDisablePolicy,
        },
    },
};

use crate::{WORKER_CPU_SECONDS, WORKER_MEMORY};

fn last(what: &str) -> String {
    format!("{what}: {}", std::io::Error::last_os_error())
}

fn wide(text: &OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    text.encode_wide().chain([0]).collect()
}

/// A yes or no this process's token answers.
fn token_says(token: HANDLE, what: TOKEN_INFORMATION_CLASS) -> bool {
    let mut answer = 0u32;
    let mut size = 0;
    // SAFETY: the buffer is live and as large as the call is told.
    let told = unsafe {
        GetTokenInformation(
            token,
            what,
            (&raw mut answer).cast(),
            size_of::<u32>() as u32,
            &mut size,
        )
    };
    told != 0 && answer != 0
}

/// How many capabilities the token has.
fn capabilities(token: HANDLE) -> Result<u32, String> {
    // Aligned for TOKEN_GROUPS, and room for more than any token has here.
    let mut buffer = [0u64; 512];
    let mut size = 0;
    // SAFETY: the buffer is live and as large as the call is told.
    let told = unsafe {
        GetTokenInformation(
            token,
            TokenCapabilities,
            buffer.as_mut_ptr().cast(),
            size_of_val(&buffer) as u32,
            &mut size,
        )
    };
    if told == 0 {
        return Err(last("the token's capabilities"));
    }
    // SAFETY: the call filled the buffer with a TOKEN_GROUPS.
    Ok(unsafe { (*buffer.as_ptr().cast::<TOKEN_GROUPS>()).GroupCount })
}

/// Whether the token is kept from what is open to every container. Windows
/// marks such a token with an attribute of this name, and has no documented
/// way to ask for it, so the name is looked for in all it says of them.
fn is_less_privileged(token: HANDLE) -> Result<bool, String> {
    // Aligned for the pointers it is answered with.
    let mut buffer = [0u64; 512];
    let mut size = 0;
    // SAFETY: the buffer is live and as large as the call is told.
    let told = unsafe {
        GetTokenInformation(
            token,
            TokenSecurityAttributes,
            buffer.as_mut_ptr().cast(),
            size_of_val(&buffer) as u32,
            &mut size,
        )
    };
    if told == 0 {
        return Err(last("the token's attributes"));
    }
    let name: Vec<u8> = "WIN://NOALLAPPPKG"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let said: Vec<u8> = buffer.iter().flat_map(|word| word.to_le_bytes()).collect();
    Ok(said.windows(name.len()).any(|part| part == name))
}

fn in_a_bare_app_container() -> Result<(), String> {
    let mut token = std::ptr::null_mut();
    // SAFETY: a live place for the handle, closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(last("the process's token"));
    }
    let contained = token_says(token, TokenIsAppContainer);
    let less_privileged = is_less_privileged(token);
    let capabilities = capabilities(token);
    // SAFETY: opened above.
    unsafe { CloseHandle(token) };
    if !contained {
        return Err("not in an AppContainer".to_owned());
    }
    if !less_privileged? {
        return Err("in an AppContainer of the usual privilege".to_owned());
    }
    match capabilities? {
        0 => Ok(()),
        some => Err(format!("in an AppContainer with {some} capabilities")),
    }
}

fn without_win32k() -> Result<(), String> {
    let mut flags = 0u32;
    // SAFETY: the policy is one word, and `flags` is live.
    let told = unsafe {
        GetProcessMitigationPolicy(
            GetCurrentProcess(),
            ProcessSystemCallDisablePolicy,
            (&raw mut flags).cast(),
            size_of::<u32>(),
        )
    };
    match told {
        0 => Err(last("the system call policy")),
        _ if flags & 1 == 1 => Ok(()),
        _ => Err("the graphics part of the kernel is open to it".to_owned()),
    }
}

fn in_a_tight_job() -> Result<(), String> {
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    // SAFETY: no handle means this process's own job; the buffer is live and
    // as large as the call is told.
    let told = unsafe {
        QueryInformationJobObject(
            std::ptr::null_mut(),
            JobObjectExtendedLimitInformation,
            (&raw mut limits).cast::<c_void>(),
            size_of_val(&limits) as u32,
            std::ptr::null_mut(),
        )
    };
    if told == 0 {
        return Err(last("the process's job"));
    }
    let basic = limits.BasicLimitInformation;
    let set = JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_PROCESS_MEMORY
        | JOB_OBJECT_LIMIT_PROCESS_TIME;
    if basic.LimitFlags & set != set
        || basic.ActiveProcessLimit != 1
        || limits.ProcessMemoryLimit as u64 > WORKER_MEMORY
        || basic.PerProcessUserTimeLimit > WORKER_CPU_SECONDS as i64 * 10_000_000
    {
        return Err("not in a job with the worker's limits".to_owned());
    }
    Ok(())
}

pub(super) fn confine() -> Result<(), String> {
    // A worker that a picture brings down just ends, with no window.
    // SAFETY: sets this process's error mode.
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX)
    };
    in_a_bare_app_container()?;
    without_win32k()?;
    in_a_tight_job()
}

/// - `registry`: opens the key `value` of the user's registry;
/// - `process`: opens the process with the ID `value` to read its memory;
/// - `windows`: loads `value` (user32.dll, say) and asks it for the desktop's
///   window.
pub(super) fn probe(name: &str, value: &OsStr) -> Option<i32> {
    let opened = match name {
        "registry" => {
            let mut key = std::ptr::null_mut();
            // SAFETY: a NUL-terminated name and a live place for the key.
            let answer = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    wide(value).as_ptr(),
                    0,
                    KEY_READ,
                    &mut key,
                )
            };
            if answer == 0 {
                // SAFETY: opened above.
                unsafe { RegCloseKey(key) };
                Ok(())
            } else {
                Err(std::io::Error::from_raw_os_error(answer as i32))
            }
        }
        "process" => {
            let id = value.to_string_lossy().parse().ok()?;
            // SAFETY: opens a process by its ID.
            let process =
                unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, id) };
            if process.is_null() {
                Err(std::io::Error::last_os_error())
            } else {
                // SAFETY: opened above.
                unsafe { CloseHandle(process) };
                Ok(())
            }
        }
        "windows" => {
            // SAFETY: a NUL-terminated name, and a function of no arguments
            // of the library it was found in.
            unsafe {
                let library = LoadLibraryW(wide(value).as_ptr());
                if library.is_null() {
                    Err(std::io::Error::last_os_error())
                } else {
                    match GetProcAddress(library, c"GetDesktopWindow".as_ptr().cast()) {
                        None => Err(std::io::Error::last_os_error()),
                        Some(desktop) => {
                            let desktop: unsafe extern "system" fn() -> *mut c_void =
                                std::mem::transmute(desktop);
                            if desktop().is_null() {
                                Err(std::io::Error::other("no desktop window"))
                            } else {
                                Ok(())
                            }
                        }
                    }
                }
            }
        }
        _ => return None,
    };
    println!("{name} {value:?}: {opened:?}");
    Some(i32::from(opened.is_ok()))
}
