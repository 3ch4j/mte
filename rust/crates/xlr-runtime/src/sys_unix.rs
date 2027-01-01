//! Minimal audited POSIX process-tree helper. The only `unsafe` in the process supervisor lives here.

use std::io;

/// A process group rooted at the child spawned with `process_group(0)`.
pub struct ProcessTree {
    pgid: u32,
}

impl ProcessTree {
    pub fn new(pid: u32) -> Self {
        Self { pgid: pid }
    }

    /// Send SIGKILL to the entire process group (`-pgid`). An already-gone group is not an error.
    pub fn kill(&self) -> io::Result<()> {
        let pgid = self.pgid.min(i32::MAX as u32) as i32;
        if pgid <= 0 {
            return Ok(());
        }
        // SAFETY: `kill(-pgid, SIGKILL)` is a thread-safe syscall taking only integer arguments. The
        // process group was created for our direct child with `process_group(0)` in the same spawn
        // path, so killing it cannot reach an unrelated group.
        let result = unsafe { libc::kill(-pgid, libc::SIGKILL) };
        if result == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            Ok(())
        } else {
            Err(err)
        }
    }
}

/// Whether a process with this PID is still present (used by process-supervision tests).
pub fn process_is_alive(pid: u32) -> bool {
    let pid = pid.min(i32::MAX as u32) as i32;
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 performs only an existence/permission check and never delivers a signal.
    let result = unsafe { libc::kill(pid, 0) };
    if result == 0 {
        return true;
    }
    io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}
