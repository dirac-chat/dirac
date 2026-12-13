//! Windows: the worker is started shut in, since a process here cannot shut
//! itself in:
//!
//! - in a less privileged AppContainer with no capabilities: what the user,
//!   or every app from the store, may open is denied it, files, registry and
//!   other processes alike, all but the programs and libraries of Windows
//!   itself, and it has no network. Windows starts nothing in
//!   a container it was not told of, and gives one it is told of a folder and
//!   a registry key to write to: those are taken away again;
//! - without the graphics part of the kernel (win32k), the code the system
//!   itself is most attacked through, without making or changing code while
//!   it runs, without libraries that are not Microsoft's, and without
//!   starting a process;
//! - in a job that holds it to its memory, its processor time and one
//!   process, keeps it from the clipboard and the rest of the desktop, and
//!   ends it when this process ends;
//! - given nothing but the three pipes it talks through.
//!
//! The container opens only files that name it. An app installed for one user
//! lies in that user's folder, which names only them, so the worker's program
//! (that one file) is opened to the container before it is first started:
//! the user owns it, so this takes no administrator. Where an administrator
//! installed the app, under Program Files, it is open to every container
//! already.
//!
//! An app that runs from a package (the Microsoft Store's) cannot start such a
//! container: Windows adds the right to the package's data to it. There the
//! app starts a small program outside the package, the relay
//! ([`run_as_relay`]), and that one starts the worker as above, with the pipes it
//! was given, and ends as the worker does. The app ends the relay, and that
//! the worker.
//!
//! The worker checks all this before it reads anything (`confine::windows`).

use std::{
    ffi::{OsStr, OsString, c_void},
    fs::File,
    io::{self, Write},
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
    sync::{Arc, Mutex, PoisonError},
};

use windows_sys::Win32::{
    Foundation::{
        ERROR_ALREADY_EXISTS, ERROR_COMMITMENT_LIMIT, ERROR_FILE_NOT_FOUND,
        ERROR_INVALID_PARAMETER, ERROR_NO_SYSTEM_RESOURCES, ERROR_NOT_ENOUGH_MEMORY,
        ERROR_OUTOFMEMORY, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION, HANDLE,
        HANDLE_FLAG_INHERIT, LocalFree, SetHandleInformation, WAIT_OBJECT_0,
    },
    Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        Authorization::{
            EXPLICIT_ACCESS_W, GRANT_ACCESS, GetNamedSecurityInfoW, SE_FILE_OBJECT,
            SetEntriesInAclW, SetNamedSecurityInfoW, TRUSTEE_IS_SID, TRUSTEE_W,
        },
        DACL_SECURITY_INFORMATION, EqualSid, FreeSid, GetAce,
        Isolation::{CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName},
        NO_INHERITANCE, PSID, SECURITY_CAPABILITIES,
    },
    Storage::FileSystem::{FILE_GENERIC_EXECUTE, FILE_GENERIC_READ},
    System::{
        JobObjects::{
            CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
            JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_LIMIT_PROCESS_TIME,
            JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, JOB_OBJECT_UILIMIT_DESKTOP,
            JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS,
            JOB_OBJECT_UILIMIT_GLOBALATOMS, JOB_OBJECT_UILIMIT_HANDLES,
            JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
            JOB_OBJECT_UILIMIT_WRITECLIPBOARD, JOBOBJECT_BASIC_UI_RESTRICTIONS,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicUIRestrictions,
            JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
        },
        Pipes::CreatePipe,
        Registry::{HKEY_CURRENT_USER, RegDeleteTreeW},
        SystemInformation::GetSystemDirectoryW,
        SystemServices::ACCESS_ALLOWED_ACE_TYPE,
        Threading::{
            CREATE_UNICODE_ENVIRONMENT, CreateMutexW, CreateProcessW, DETACHED_PROCESS,
            DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
            INFINITE, InitializeProcThreadAttributeList,
            PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
            PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            PROC_THREAD_ATTRIBUTE_JOB_LIST, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, PROCESS_INFORMATION, ReleaseMutex,
            STARTF_USESTDHANDLES, STARTUPINFOEXW, UpdateProcThreadAttribute, WaitForSingleObject,
        },
    },
};

use super::{Running, Worker};
use crate::{Refusal, WORKER_CPU_SECONDS, WORKER_MEMORY, exit};

/// The AppContainer's name, from which Windows derives its identity: the same
/// on every computer, so that what was opened to it stays open to it.
const CONTAINER: &str = "chat.dirac.thumbnails";

// Values of winbase.h that `windows-sys` leaves out.
const CHILD_PROCESS_RESTRICTED: u32 = 1;
const ALL_APPLICATION_PACKAGES_OPT_OUT: u32 = 1;
/// PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY, and its
/// PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_ENABLE_PROCESS_TREE: the process
/// and what it starts are outside the package.
const DESKTOP_APP_POLICY: u32 = 0x0002_0012;
const OUTSIDE_THE_PACKAGE: u32 = 1;

/// PROCESS_CREATION_MITIGATION_POLICY_*, each "always on".
const MITIGATIONS: u64 = {
    const DEP: u64 = 1;
    const FORCE_RELOCATE_IMAGES: u64 = 1 << 8;
    const HEAP_TERMINATE: u64 = 1 << 12;
    const BOTTOM_UP_ASLR: u64 = 1 << 16;
    const HIGH_ENTROPY_ASLR: u64 = 1 << 20;
    const STRICT_HANDLE_CHECKS: u64 = 1 << 24;
    const WIN32K_SYSTEM_CALL_DISABLE: u64 = 1 << 28;
    const EXTENSION_POINT_DISABLE: u64 = 1 << 32;
    const PROHIBIT_DYNAMIC_CODE: u64 = 1 << 36;
    const BLOCK_NON_MICROSOFT_BINARIES: u64 = 1 << 44;
    const FONT_DISABLE: u64 = 1 << 48;
    const IMAGE_LOAD_NO_REMOTE: u64 = 1 << 52;
    const IMAGE_LOAD_NO_LOW_LABEL: u64 = 1 << 56;
    const IMAGE_LOAD_PREFER_SYSTEM32: u64 = 1 << 60;
    DEP | FORCE_RELOCATE_IMAGES
        | HEAP_TERMINATE
        | BOTTOM_UP_ASLR
        | HIGH_ENTROPY_ASLR
        | STRICT_HANDLE_CHECKS
        | WIN32K_SYSTEM_CALL_DISABLE
        | EXTENSION_POINT_DISABLE
        | PROHIBIT_DYNAMIC_CODE
        | BLOCK_NON_MICROSOFT_BINARIES
        | FONT_DISABLE
        | IMAGE_LOAD_NO_REMOTE
        | IMAGE_LOAD_NO_LOW_LABEL
        | IMAGE_LOAD_PREFER_SYSTEM32
};

/// PROCESS_CREATION_MITIGATION_POLICY2_*, which came later: left out where
/// Windows does not know them.
const LATER_MITIGATIONS: u64 = {
    const RESTRICT_INDIRECT_BRANCH_PREDICTION: u64 = 1 << 16;
    const FSCTL_SYSTEM_CALL_DISABLE: u64 = 1 << 56;
    RESTRICT_INDIRECT_BRANCH_PREDICTION | FSCTL_SYSTEM_CALL_DISABLE
};

pub(super) struct Process {
    job: OwnedHandle,
    process: Arc<OwnedHandle>,
}

impl Process {
    pub(super) fn kill(&mut self) {
        // SAFETY: a job this holds open.
        unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) };
    }

    /// Waits for it to end: its exit code, and how it ended in words.
    pub(super) async fn ended(&mut self) -> io::Result<(Option<i32>, String)> {
        let process = self.process.clone();
        tokio::task::spawn_blocking(move || wait(&process))
            .await
            .map_err(io::Error::other)?
            .map(|code| (Some(code), format!("exit code: {code:#x}")))
    }

    /// What `CreateProcessW` started in `job`.
    fn of(job: OwnedHandle, started: PROCESS_INFORMATION) -> Self {
        // SAFETY: both were just made for this process to own.
        let process = unsafe {
            drop(OwnedHandle::from_raw_handle(started.hThread));
            OwnedHandle::from_raw_handle(started.hProcess)
        };
        Self {
            job,
            process: Arc::new(process),
        }
    }
}

/// Waits for `process` to end: its exit code.
fn wait(process: &OwnedHandle) -> io::Result<i32> {
    let mut code = 0;
    // SAFETY: an open process, and a live place for its code.
    unsafe {
        if WaitForSingleObject(process.as_raw_handle(), INFINITE) != WAIT_OBJECT_0
            || GetExitCodeProcess(process.as_raw_handle(), &mut code) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(code as i32)
}

impl Drop for Process {
    fn drop(&mut self) {
        // Not left to the last handle: the worker ends now.
        self.kill();
    }
}

/// Whether the worker ended so before it ran any of its own: Windows did not
/// start the program, or a library it needs.
pub(super) fn never_began(code: Option<i32>) -> bool {
    const ACCESS_DENIED: u32 = 0xC000_0022;
    const DLL_NOT_FOUND: u32 = 0xC000_0135;
    const ENTRY_POINT_NOT_FOUND: u32 = 0xC000_0139;
    const DLL_INIT_FAILED: u32 = 0xC000_0142;
    const INVALID_IMAGE_HASH: u32 = 0xC000_0428;
    code.is_some_and(|code| {
        matches!(
            code as u32,
            ACCESS_DENIED
                | DLL_NOT_FOUND
                | ENTRY_POINT_NOT_FOUND
                | DLL_INIT_FAILED
                | INVALID_IMAGE_HASH
        )
    })
}

pub(super) async fn start(worker: &Worker) -> Result<Running, Refusal> {
    let worker = worker.clone();
    tokio::task::spawn_blocking(move || {
        let (stdin, given_in) = pipe(true)?;
        let (stdout, given_out) = pipe(false)?;
        let (stderr, given_err) = pipe(false)?;
        let given = [&given_in, &given_out, &given_err].map(AsRawHandle::as_raw_handle);
        let process = match &worker.relay {
            Some(relay) => start_relay(relay, &worker, given)?,
            None => start_confined(&worker, given)?,
        };
        Ok(Running {
            stdin: Box::new(tokio::fs::File::from_std(stdin)),
            stdout: Box::new(tokio::fs::File::from_std(stdout)),
            stderr: Box::new(tokio::fs::File::from_std(stderr)),
            process,
        })
    })
    .await
    .map_err(|e| Refusal::Unavailable(e.to_string()))?
}

/// Why the worker did not start: for now, or because it cannot be confined
/// here.
fn refusal(what: &str, error: &io::Error) -> Refusal {
    let why = format!("{what}: {error}");
    match error.raw_os_error().map(|code| code as u32) {
        Some(
            ERROR_COMMITMENT_LIMIT
            | ERROR_FILE_NOT_FOUND
            | ERROR_NO_SYSTEM_RESOURCES
            | ERROR_NOT_ENOUGH_MEMORY
            | ERROR_OUTOFMEMORY
            | ERROR_PATH_NOT_FOUND
            | ERROR_SHARING_VIOLATION,
        ) => Refusal::Unavailable(why),
        _ => Refusal::Unconfined(why),
    }
}

/// `done`, or what Windows last said was wrong.
fn check(what: &str, done: windows_sys::core::BOOL) -> Result<(), Refusal> {
    match done {
        0 => Err(refusal(what, &io::Error::last_os_error())),
        _ => Ok(()),
    }
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain([0]).collect()
}

/// The AppContainer's identity.
struct Sid(PSID);

impl Sid {
    fn of_the_container() -> Result<Self, Refusal> {
        let mut sid: PSID = null_mut();
        // SAFETY: a NUL-terminated name and a live place for the pointer.
        let answer = unsafe {
            DeriveAppContainerSidFromAppContainerName(
                wide(OsStr::new(CONTAINER)).as_ptr(),
                &mut sid,
            )
        };
        match answer {
            0 => Ok(Self(sid)),
            _ => Err(Refusal::Unconfined(format!(
                "the container's identity: {answer:#x}"
            ))),
        }
    }
}

impl Drop for Sid {
    fn drop(&mut self) {
        // SAFETY: what made it says to free it so.
        unsafe { FreeSid(self.0) };
    }
}

/// Tells Windows of the container, for this user: without it nothing starts in
/// one. It stays until the app is uninstalled.
fn register() -> Result<(), Refusal> {
    const EXISTS: i32 = (0x8007_0000 | ERROR_ALREADY_EXISTS) as i32;
    let name = wide(OsStr::new(CONTAINER));
    let shown = wide(OsStr::new("Dirac thumbnails"));
    let mut sid: PSID = null_mut();
    // SAFETY: NUL-terminated texts, no capabilities, and a live place for the
    // identity, freed below.
    let answer = unsafe {
        CreateAppContainerProfile(
            name.as_ptr(),
            shown.as_ptr(),
            shown.as_ptr(),
            null(),
            0,
            &mut sid,
        )
    };
    if !sid.is_null() {
        drop(Sid(sid));
    }
    match answer {
        0 | EXISTS => Ok(()),
        // What Windows calls FACILITY_WIN32: an ordinary error in the low half.
        _ => Err(refusal(
            "registering the container",
            &io::Error::from_raw_os_error(match answer as u32 >> 16 {
                0x8007 => answer & 0xffff,
                _ => answer,
            }),
        )),
    }
}

/// Takes away what Windows gives a container to write to, if it is there:
/// the worker keeps nothing.
fn leave_it_nothing() -> Result<(), Refusal> {
    let gone = |result: io::Result<()>| match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(Refusal::Unavailable(
            format!("what the container could write to: {error}"),
        )),
        _ => Ok(()),
    };
    if let Some(folder) = std::env::var_os("LOCALAPPDATA") {
        gone(std::fs::remove_dir_all(
            Path::new(&folder).join("Packages").join(CONTAINER),
        ))?;
    }
    let key = format!(
        "Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\\
         CurrentVersion\\AppContainer\\Storage\\{CONTAINER}"
    );
    // SAFETY: a NUL-terminated name under the user's own key.
    let answer = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(OsStr::new(&key)).as_ptr()) };
    gone(match answer {
        0 => Ok(()),
        code => Err(io::Error::from_raw_os_error(code as i32)),
    })
}

const READ_AND_RUN: u32 = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;

/// Whether `acl` lets `sid` read and run its file, by name.
///
/// # Safety
/// Both must be valid.
unsafe fn names(acl: *const ACL, sid: PSID) -> bool {
    if acl.is_null() {
        return false;
    }
    // SAFETY: a valid ACL has as many entries as it says, each beginning
    // with its header; an entry of this type holds a SID at its end.
    unsafe {
        (0..u32::from((*acl).AceCount)).any(|index| {
            let mut ace = null_mut();
            GetAce(acl, index, &mut ace) != 0
                && u32::from((*ace.cast::<ACE_HEADER>()).AceType) == ACCESS_ALLOWED_ACE_TYPE
                && (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask & READ_AND_RUN == READ_AND_RUN
                && EqualSid(
                    (&raw mut (*ace.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast(),
                    sid,
                ) != 0
        })
    }
}

/// Lets the container read and run `program`, unless it may already.
fn open_to(program: &Path, sid: &Sid) -> io::Result<()> {
    let name = wide(program.as_os_str());
    let result = |code: u32| match code {
        0 => Ok(()),
        _ => Err(io::Error::from_raw_os_error(code as i32)),
    };
    let mut acl: *mut ACL = null_mut();
    let mut descriptor = null_mut();
    // SAFETY: a NUL-terminated path, and live places for what is asked for;
    // `acl` points into `descriptor`, freed at the end. The entry's trustee
    // is the live `sid`. The new ACL is freed once it is set.
    unsafe {
        result(GetNamedSecurityInfoW(
            name.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        ))?;
        let opened = if names(acl, sid.0) {
            Ok(())
        } else {
            let entry = EXPLICIT_ACCESS_W {
                grfAccessPermissions: READ_AND_RUN,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: NO_INHERITANCE,
                Trustee: TRUSTEE_W {
                    TrusteeForm: TRUSTEE_IS_SID,
                    ptstrName: sid.0.cast(),
                    ..Default::default()
                },
            };
            let mut wider: *mut ACL = null_mut();
            result(SetEntriesInAclW(1, &entry, acl, &mut wider)).and_then(|()| {
                let set = result(SetNamedSecurityInfoW(
                    name.as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    wider,
                    null(),
                ));
                LocalFree(wider.cast());
                set
            })
        };
        LocalFree(descriptor);
        opened
    }
}

/// A job that holds the worker to its limits and ends with its last handle.
fn job() -> Result<OwnedHandle, Refusal> {
    // SAFETY: an unnamed job of this process's own.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    check("a job", i32::from(!job.is_null()))?;
    // SAFETY: just made, and owned by nothing else.
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
        | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        | JOB_OBJECT_LIMIT_PROCESS_MEMORY
        | JOB_OBJECT_LIMIT_PROCESS_TIME;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    // In steps of 100 nanoseconds.
    limits.BasicLimitInformation.PerProcessUserTimeLimit = WORKER_CPU_SECONDS as i64 * 10_000_000;
    limits.ProcessMemoryLimit = WORKER_MEMORY as usize;
    // SAFETY: the class and its structure, live and of the size given.
    check("the job's limits", unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    let desktop = JOBOBJECT_BASIC_UI_RESTRICTIONS {
        UIRestrictionsClass: JOB_OBJECT_UILIMIT_DESKTOP
            | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
            | JOB_OBJECT_UILIMIT_EXITWINDOWS
            | JOB_OBJECT_UILIMIT_GLOBALATOMS
            | JOB_OBJECT_UILIMIT_HANDLES
            | JOB_OBJECT_UILIMIT_READCLIPBOARD
            | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
            | JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
    };
    // SAFETY: as above.
    check("the job's desktop", unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectBasicUIRestrictions,
            (&raw const desktop).cast(),
            size_of_val(&desktop) as u32,
        )
    })?;
    Ok(job)
}

/// A pipe: the end this process keeps, and the one the worker inherits.
/// `to_worker` says which way it goes.
fn pipe(to_worker: bool) -> Result<(File, OwnedHandle), Refusal> {
    let (mut read, mut write): (HANDLE, HANDLE) = (null_mut(), null_mut());
    // SAFETY: live places for two handles, owned from here on.
    let (read, write) = unsafe {
        check("a pipe", CreatePipe(&mut read, &mut write, null(), 0))?;
        (
            OwnedHandle::from_raw_handle(read),
            OwnedHandle::from_raw_handle(write),
        )
    };
    let (kept, given) = if to_worker {
        (write, read)
    } else {
        (read, write)
    };
    // SAFETY: a handle this owns.
    check("a pipe's end", unsafe {
        SetHandleInformation(
            given.as_raw_handle(),
            HANDLE_FLAG_INHERIT,
            HANDLE_FLAG_INHERIT,
        )
    })?;
    Ok((File::from(kept), given))
}

/// The attributes a process is created with. What they point to must live
/// as long as they do.
struct Attributes(Vec<usize>);

impl Attributes {
    fn new(count: u32) -> Result<Self, Refusal> {
        let mut size = 0;
        // SAFETY: asks only the size.
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size) };
        let mut list = vec![0usize; size.div_ceil(size_of::<usize>())];
        // SAFETY: as large as was asked for, and aligned for pointers.
        check("the attributes", unsafe {
            InitializeProcThreadAttributeList(list.as_mut_ptr().cast(), count, 0, &mut size)
        })?;
        Ok(Self(list))
    }

    /// # Safety
    /// `value` must be what `attribute` takes, and outlive this.
    unsafe fn set<T: ?Sized>(&mut self, attribute: u32, value: &T) -> Result<(), Refusal> {
        // SAFETY: an initialized list with room for it, and the caller's word
        // for the value.
        check(&format!("the attribute {attribute:#x}"), unsafe {
            UpdateProcThreadAttribute(
                self.0.as_mut_ptr().cast(),
                0,
                attribute as usize,
                std::ptr::from_ref(value).cast::<c_void>(),
                size_of_val(value),
                null_mut(),
                null(),
            )
        })
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: initialized in `new`.
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) };
    }
}

/// `program` and `args` as one command line. None of them holds a quotation
/// mark, or ends in a backslash.
fn command_line(program: &Path, args: &[OsString]) -> Vec<u16> {
    let quote = u16::from(b'"');
    let mut line = Vec::new();
    for part in std::iter::once(program.as_os_str()).chain(args.iter().map(AsRef::as_ref)) {
        line.push(quote);
        line.extend(part.encode_wide().filter(|unit| *unit != quote));
        line.extend([quote, u16::from(b' ')]);
    }
    line.pop();
    line.push(0);
    line
}

/// The folder of the system's programs and libraries.
fn system_folder() -> Result<Vec<u16>, Refusal> {
    let mut path = vec![0u16; 512];
    // SAFETY: a live buffer of the length given.
    let length = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) } as usize;
    if length == 0 || length >= path.len() {
        return Err(Refusal::Unavailable("no system folder".to_owned()));
    }
    path.truncate(length);
    path.push(0);
    Ok(path)
}

/// The worker's environment: only where Windows is, which its own libraries
/// ask, and the folder Windows makes the container's own out of, without which
/// it starts none. By name, as Windows wants them.
fn environment() -> Vec<u16> {
    let mut block = Vec::new();
    for name in ["LOCALAPPDATA", "SystemRoot"] {
        if let Some(value) = std::env::var_os(name) {
            block.extend(name.encode_utf16());
            block.push(u16::from(b'='));
            block.extend(value.encode_wide());
            block.push(0);
        }
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

/// Starts `worker` shut in, with `handles` as its three streams.
fn start_confined(worker: &Worker, handles: [HANDLE; 3]) -> Result<Process, Refusal> {
    let sid = Sid::of_the_container()?;
    // Where this is not allowed, the program may be open to the container
    // all the same: whether it starts says so.
    let opened = open_to(&worker.program, &sid);
    let job = job()?;

    let capabilities = SECURITY_CAPABILITIES {
        AppContainerSid: sid.0,
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let jobs: [HANDLE; 1] = [job.as_raw_handle()];
    let program = wide(worker.program.as_os_str());
    let folder = system_folder()?;
    let environment = environment();

    let create = |mitigations: &[u64]| -> Result<PROCESS_INFORMATION, (u32, Refusal)> {
        let mut attributes = Attributes::new(6).map_err(|why| (0, why))?;
        // SAFETY: each value is what its attribute takes, and all of them
        // outlive `attributes`.
        unsafe {
            attributes
                .set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities)
                .and_then(|()| {
                    attributes.set(
                        PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
                        &ALL_APPLICATION_PACKAGES_OPT_OUT,
                    )
                })
                .and_then(|()| {
                    attributes.set(
                        PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
                        &CHILD_PROCESS_RESTRICTED,
                    )
                })
                .and_then(|()| attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles))
                .and_then(|()| attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs))
                .map_err(|why| (0, why))?;
            attributes
                .set(PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY, mitigations)
                .map_err(|why| (ERROR_INVALID_PARAMETER, why))?;
        }
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        [
            startup.StartupInfo.hStdInput,
            startup.StartupInfo.hStdOutput,
            startup.StartupInfo.hStdError,
        ] = handles;
        startup.lpAttributeList = attributes.0.as_mut_ptr().cast();
        let mut line = command_line(&worker.program, &worker.args);
        let mut started = PROCESS_INFORMATION::default();
        // SAFETY: NUL-terminated names, a command line of its own to write
        // to, an environment ended by two NULs, and a startup structure whose
        // attributes are live. Only the handles in the list are inherited.
        let done = unsafe {
            CreateProcessW(
                program.as_ptr(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | DETACHED_PROCESS,
                environment.as_ptr().cast(),
                folder.as_ptr(),
                (&raw const startup).cast(),
                &mut started,
            )
        };
        if done == 0 {
            let error = io::Error::last_os_error();
            let code = error.raw_os_error().unwrap_or_default() as u32;
            return Err((code, refusal("the confined start", &error)));
        }
        Ok(started)
    };
    let mitigated = || match create(&[MITIGATIONS, LATER_MITIGATIONS]) {
        // This Windows does not know the later ones.
        Err((ERROR_INVALID_PARAMETER, _)) => create(&[MITIGATIONS]),
        other => other,
    };
    // One at a time: none starts while another is telling Windows of the
    // container, or taking away what that made.
    static ONE: Mutex<()> = Mutex::new(());
    let one = ONE.lock().unwrap_or_else(PoisonError::into_inner);
    leave_it_nothing()?;
    let started = match mitigated() {
        // The program is there, so it is the container Windows does not know:
        // the first start for this user.
        Err((ERROR_FILE_NOT_FOUND, _)) if worker.program.is_file() => {
            register()?;
            leave_it_nothing()?;
            mitigated()
        }
        other => other,
    }
    .map_err(|(_, why)| match (why, &opened) {
        (Refusal::Unconfined(why), Err(error)) => Refusal::Unconfined(format!(
            "{why}; the program could not be opened to its container: {error}"
        )),
        (why, _) => why,
    })?;
    drop(one);
    Ok(Process::of(job, started))
}

/// A job that ends the relay with its last handle. The worker is not in it,
/// but in the one the relay makes, which ends with the relay.
fn relay_job() -> Result<OwnedHandle, Refusal> {
    // SAFETY: an unnamed job of this process's own.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    check("the relay's job", i32::from(!job.is_null()))?;
    // SAFETY: just made, and owned by nothing else.
    let job = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
    // SAFETY: the class and its structure, live and of the size given.
    check("the relay's job's limits", unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        )
    })?;
    Ok(job)
}

/// Starts `relay` outside the package, to start `worker` with `handles` as
/// its three streams.
fn start_relay(relay: &Path, worker: &Worker, handles: [HANDLE; 3]) -> Result<Process, Refusal> {
    let job = relay_job()?;
    let jobs: [HANDLE; 1] = [job.as_raw_handle()];
    let mut attributes = Attributes::new(3)?;
    // SAFETY: each value is what its attribute takes, and all of them
    // outlive `attributes`.
    unsafe {
        attributes.set(DESKTOP_APP_POLICY, &OUTSIDE_THE_PACKAGE)?;
        attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
        attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
    }
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ] = handles;
    startup.lpAttributeList = attributes.0.as_mut_ptr().cast();
    let program = wide(relay.as_os_str());
    let args: Vec<OsString> = std::iter::once(worker.program.clone().into())
        .chain(worker.args.iter().cloned())
        .collect();
    let mut line = command_line(relay, &args);
    let folder = system_folder()?;
    let environment = environment();
    let mut started = PROCESS_INFORMATION::default();
    // SAFETY: as for the worker's own start.
    check("the relay's start", unsafe {
        CreateProcessW(
            program.as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | DETACHED_PROCESS,
            environment.as_ptr().cast(),
            folder.as_ptr(),
            (&raw const startup).cast(),
            &mut started,
        )
    })?;
    Ok(Process::of(job, started))
}

/// All the relay does (`src/relay.rs`): starts the worker its arguments name,
/// waits for it, and returns what to exit with.
pub fn run_as_relay(args: impl IntoIterator<Item = OsString>) -> i32 {
    let mut args = args.into_iter().skip(1);
    let Some(program) = args.next() else {
        return exit::BAD_REQUEST;
    };
    let (why, code) = match relay(&Worker::new(program, args)) {
        Ok(code) => return code,
        Err(Refusal::Unconfined(why)) => (why, exit::NO_SANDBOX),
        Err(Refusal::Unavailable(why)) => (why, exit::NOT_STARTED),
        Err(other) => (format!("{other:?}"), exit::NOT_STARTED),
    };
    let _ = writeln!(io::stderr(), "{why}");
    code
}

fn relay(worker: &Worker) -> Result<i32, Refusal> {
    let handles = [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ];
    for handle in handles {
        // SAFETY: one of this process's own streams.
        check("the relay's streams", unsafe {
            SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
        })?;
    }
    // One relay at a time, as one thread at a time in `start_confined`.
    // SAFETY: a NUL-terminated name; the handle is owned from here on.
    let one = unsafe {
        let one = CreateMutexW(null(), 0, wide(OsStr::new(CONTAINER)).as_ptr());
        check("the relays' turn", i32::from(!one.is_null()))?;
        OwnedHandle::from_raw_handle(one)
    };
    // A relay that was ended in its turn gives it up too.
    // SAFETY: a mutex this holds open.
    unsafe { WaitForSingleObject(one.as_raw_handle(), INFINITE) };
    let started = start_confined(worker, handles);
    // SAFETY: waited for above, on this thread.
    unsafe { ReleaseMutex(one.as_raw_handle()) };
    wait(&started?.process)
        .map_err(|error| Refusal::Unavailable(format!("the worker's end: {error}")))
}
