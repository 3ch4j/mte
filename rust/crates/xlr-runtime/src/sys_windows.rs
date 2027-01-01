//! Windows process-tree supervision: suspended spawn + Kill-On-Close Job Object before resume.
//! Fails closed if any supervision step fails.

use std::ffi::c_void;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::io::RawHandle;
use std::ptr::null;

use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

pub struct ProcessTree {
    job: HANDLE,
}

// The job handle is an owned kernel handle usable from any thread.
unsafe impl Send for ProcessTree {}
unsafe impl Sync for ProcessTree {}

impl ProcessTree {
    pub fn kill(&self) -> io::Result<()> {
        // SAFETY: `self.job` was created by CreateJobObjectW and is kept open for the lifetime of self.
        let ok = unsafe { TerminateJobObject(self.job, 1) };
        if ok != 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        if !self.job.is_null() && self.job != INVALID_HANDLE_VALUE {
            // SAFETY: closing our owned job handle; Kill-On-Close terminates any remaining members.
            unsafe {
                CloseHandle(self.job);
            }
        }
    }
}

/// Assign a freshly spawned, still-suspended process to a Kill-On-Close Job Object and resume it.
/// Any failure returns an error so the caller can kill the process and fail closed.
pub fn assign_and_resume(process_handle: RawHandle, pid: u32) -> Result<ProcessTree, String> {
    let process: HANDLE = process_handle;

    // SAFETY: both pointers are null (default attributes and unnamed job).
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() || job == INVALID_HANDLE_VALUE {
        return Err(format!(
            "CreateJobObjectW failed: {}",
            io::Error::last_os_error()
        ));
    }
    let tree = ProcessTree { job };

    // SAFETY: zeroed JOBOBJECT_EXTENDED_LIMIT_INFORMATION is a valid POD initialization.
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: `info` is valid for the duration of the call and its size is exact.
    let ok = unsafe {
        SetInformationJobObject(
            tree.job,
            JobObjectExtendedLimitInformation,
            &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return Err(format!(
            "SetInformationJobObject failed: {}",
            io::Error::last_os_error()
        ));
    }

    // SAFETY: both handles are valid and the process was spawned with CREATE_SUSPENDED.
    let ok = unsafe { AssignProcessToJobObject(tree.job, process) };
    if ok == 0 {
        return Err(format!(
            "AssignProcessToJobObject failed: {}",
            io::Error::last_os_error()
        ));
    }

    // The job is assigned: only now resume the suspended process.
    resume_process_threads(pid)
        .map_err(|err| format!("failed to resume supervised process: {err}"))?;
    Ok(tree)
}

struct SnapshotHandle(HANDLE);

impl Drop for SnapshotHandle {
    fn drop(&mut self) {
        // SAFETY: owns the snapshot handle returned by CreateToolhelp32Snapshot.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn resume_process_threads(pid: u32) -> io::Result<()> {
    // SAFETY: TH32CS_SNAPTHREAD with pid 0 snapshots all system threads.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    let _snapshot = SnapshotHandle(snapshot);

    // SAFETY: THREADENTRY32 is a POD struct; zeroed then dwSize set as required by the API.
    let mut entry: THREADENTRY32 = unsafe { zeroed() };
    entry.dwSize = size_of::<THREADENTRY32>() as u32;

    // SAFETY: snapshot is a valid handle and entry has the required dwSize.
    let mut ok = unsafe { Thread32First(snapshot, &mut entry) };
    let mut resumed = 0usize;
    while ok != 0 {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: OpenThread with an explicit access mask and thread id from the snapshot.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            if thread.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: thread is a valid handle; ResumeThread decrements the suspend count.
            let previous = unsafe { ResumeThread(thread) };
            // SAFETY: closing the temporary thread handle.
            unsafe {
                CloseHandle(thread);
            }
            if previous == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            resumed += 1;
        }
        // SAFETY: snapshot handle and initialized entry; API advances the iterator.
        ok = unsafe { Thread32Next(snapshot, &mut entry) };
    }
    if resumed == 0 {
        return Err(io::Error::other(
            "no suspended thread found for spawned process",
        ));
    }
    Ok(())
}
