use encoding_rs::GBK;
use std::{
    ffi::OsStr,
    fs::File,
    io::{self, BufRead, BufReader, Read},
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::SECURITY_ATTRIBUTES,
    System::{
        JobObjects::*,
        Pipes::{CreatePipe, PeekNamedPipe},
        Threading::*,
    },
};

pub fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

pub fn quote_arg(value: &str) -> String {
    if !value.is_empty() && !value.contains([' ', '\t', '\r', '\n', '"']) {
        return value.into();
    }
    let mut quoted = String::from("\"");
    let mut slashes = 0;
    for ch in value.chars() {
        if ch == '\\' {
            slashes += 1;
            continue;
        }
        quoted.extend(std::iter::repeat_n(
            '\\',
            if ch == '"' { slashes * 2 + 1 } else { slashes },
        ));
        slashes = 0;
        quoted.push(ch);
    }
    quoted.extend(std::iter::repeat_n('\\', slashes * 2));
    quoted.push('"');
    quoted
}

pub fn system_program(relative: &str) -> PathBuf {
    let mut path = vec![0; 32768];
    let count = unsafe {
        windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW(
            path.as_mut_ptr(),
            path.len() as u32,
        )
    };
    assert!(
        count > 0 && (count as usize) < path.len(),
        "Windows system directory unavailable"
    );
    use std::os::windows::ffi::OsStringExt;
    PathBuf::from(std::ffi::OsString::from_wide(&path[..count as usize])).join(relative)
}

pub(crate) fn resolve(program: &str, cwd: Option<&Path>) -> io::Result<PathBuf> {
    let mut name = PathBuf::from(program);
    if name.extension().is_none() {
        name.set_extension("exe");
    }
    if !name
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err(io::Error::other(
            "请指定 .exe，脚本可由 cmd.exe 或 powershell.exe 显式执行",
        ));
    }
    if name.is_absolute() {
        return Ok(name);
    }
    if name.components().count() > 1 {
        return cwd
            .map(|dir| dir.join(name))
            .ok_or_else(|| io::Error::other("相对路径需要指定工作目录"));
    }
    let search_path = std::env::var_os("PATH");
    cwd.into_iter()
        .map(Path::to_owned)
        .chain(std::iter::once(system_program("")))
        .chain(search_path.iter().flat_map(std::env::split_paths))
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&name))
        .find(|path| path.is_file())
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("找不到程序 {program}")))
}

pub enum Invocation<'a> {
    Direct(&'a str, &'a [String]),
    Shell(&'a str),
    Status(&'a str),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Exit(u32),
    Timeout,
    Aborted,
}

fn pipe(child_reads: bool) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let (mut input, mut output) = (null_mut(), null_mut());
    if unsafe { CreatePipe(&mut input, &mut output, &attributes, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let (input, output) = unsafe {
        (
            OwnedHandle::from_raw_handle(input),
            OwnedHandle::from_raw_handle(output),
        )
    };
    let parent = if child_reads { &output } else { &input };
    if unsafe { SetHandleInformation(parent.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((input, output))
}

struct Attributes {
    storage: Vec<usize>,
}

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        let mut storage = vec![0; size.div_ceil(size_of::<usize>())];
        if unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), 2, 0, &mut size)
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { storage })
    }

    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }

    fn set(&mut self, attribute: usize, handles: &[HANDLE]) -> io::Result<()> {
        if unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                attribute,
                handles.as_ptr().cast(),
                std::mem::size_of_val(handles),
                null_mut(),
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.ptr()) }
    }
}

fn job(detached_children: bool) -> io::Result<OwnedHandle> {
    let handle = unsafe { CreateJobObjectW(null(), null()) };
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = if detached_children {
        JOB_OBJECT_LIMIT_BREAKAWAY_OK
    } else {
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    };
    if unsafe {
        SetInformationJobObject(
            handle.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(handle)
}

fn active(job: HANDLE) -> io::Result<u32> {
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    if unsafe {
        QueryInformationJobObject(
            job,
            JobObjectBasicAccountingInformation,
            (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(info.ActiveProcesses)
}

struct StepOutput<'a> {
    pipe: File,
    finished: &'a AtomicBool,
    remaining: Option<usize>,
}

impl Read for StepOutput<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        loop {
            if let Some(remaining) = self.remaining.as_mut() {
                let limit = buffer.len().min(*remaining);
                let count = self.pipe.read(&mut buffer[..limit])?;
                *remaining -= count;
                return Ok(count);
            }

            let finished = self.finished.load(Ordering::Acquire);
            let mut available = 0;
            // Each pipe has one reader. Read only bytes already queued so an inherited
            // write handle cannot keep this reader waiting after the main process exits.
            if unsafe {
                PeekNamedPipe(
                    self.pipe.as_raw_handle(),
                    null_mut(),
                    0,
                    null_mut(),
                    &mut available,
                    null_mut(),
                )
            } == 0
            {
                let error = io::Error::last_os_error();
                return if error.kind() == io::ErrorKind::BrokenPipe {
                    Ok(0)
                } else {
                    Err(error)
                };
            }
            if finished {
                self.remaining = Some(available as usize);
            } else if available > 0 {
                let limit = buffer.len().min(available as usize);
                return self.pipe.read(&mut buffer[..limit]);
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

fn read_output(reader: impl Read, emit: impl Fn(&str)) -> io::Result<()> {
    let mut reader = BufReader::new(reader);
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        if reader
            .by_ref()
            .take(256 * 1024)
            .read_until(b'\n', &mut bytes)?
            == 0
        {
            return Ok(());
        }
        while matches!(bytes.last(), Some(b'\n' | b'\r')) {
            bytes.pop();
        }
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        match std::str::from_utf8(bytes) {
            Ok(line) => emit(line),
            Err(_) => emit(&GBK.decode(bytes).0),
        }
    }
}

pub fn run(
    invocation: Invocation<'_>,
    cwd: Option<&Path>,
    timeout: Duration,
    detached_children: bool,
    cancel: &AtomicBool,
    emit: impl Fn(&str, &str) + Sync,
) -> io::Result<Outcome> {
    run_observed(
        invocation,
        cwd,
        timeout,
        detached_children,
        cancel,
        emit,
        || {},
    )
}

pub fn run_observed(
    invocation: Invocation<'_>,
    cwd: Option<&Path>,
    timeout: Duration,
    detached_children: bool,
    cancel: &AtomicBool,
    emit: impl Fn(&str, &str) + Sync,
    before_kill: impl FnOnce(),
) -> io::Result<Outcome> {
    if cancel.load(Ordering::Acquire) {
        return Ok(Outcome::Aborted);
    }
    let hidden = matches!(invocation, Invocation::Status(_));
    let (program, args) = match invocation {
        Invocation::Status(program) => (resolve(program, cwd)?, "--status".into()),
        Invocation::Direct(program, args) => (
            resolve(program, cwd)?,
            args.iter()
                .map(|arg| quote_arg(arg))
                .collect::<Vec<_>>()
                .join(" "),
        ),
        Invocation::Shell(script) => (system_program("cmd.exe"), format!("/D /S /C \"{script}\"")),
    };
    let line = format!("{} {args}", quote_arg(&program.to_string_lossy()));
    if line.contains('\0') || cwd.is_some_and(|dir| wide(dir).split_last().unwrap().1.contains(&0))
    {
        return Err(io::Error::other("命令或路径含有 NUL 字符"));
    }
    let mut line = wide(line);
    let cwd = cwd.map(wide);
    let job = job(detached_children)?;
    let (stdin, stdin_writer) = pipe(true)?;
    let (stdout, stdout_writer) = pipe(false)?;
    let (stderr, stderr_writer) = pipe(false)?;
    let inherited = [
        stdin.as_raw_handle(),
        stdout_writer.as_raw_handle(),
        stderr_writer.as_raw_handle(),
    ];
    let jobs = [job.as_raw_handle()];
    let mut attributes = Attributes::new()?;
    attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize, &inherited)?;
    // Attach at creation so the first instruction cannot spawn outside the job.
    attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST as usize, &jobs)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    if hidden {
        startup.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
    } // wShowWindow = SW_HIDE
    [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ] = inherited;
    startup.lpAttributeList = attributes.ptr();
    let mut process = PROCESS_INFORMATION::default();
    if unsafe {
        CreateProcessW(
            wide(&program).as_ptr(),
            line.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            null(),
            cwd.as_ref().map_or(null(), |dir| dir.as_ptr()),
            &startup.StartupInfo,
            &mut process,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let child = unsafe { OwnedHandle::from_raw_handle(process.hProcess) };
    drop(unsafe { OwnedHandle::from_raw_handle(process.hThread) });
    drop(attributes);
    drop((stdin, stdin_writer, stdout_writer, stderr_writer));

    let finished = AtomicBool::new(false);
    let read = |handle: OwnedHandle, stream| {
        let pipe = File::from(handle);
        let emit = |line: &str| emit(stream, line);
        if detached_children {
            read_output(
                StepOutput {
                    pipe,
                    finished: &finished,
                    remaining: None,
                },
                emit,
            )
        } else {
            read_output(pipe, emit)
        }
    };
    thread::scope(|scope| {
        let out = scope.spawn(|| read(stdout, "stdout"));
        let err = scope.spawn(|| read(stderr, "stderr"));
        let result = (|| {
            let start = Instant::now();
            loop {
                if cancel.load(Ordering::Acquire) {
                    break Ok(Outcome::Aborted);
                }
                if start.elapsed() >= timeout {
                    break Ok(Outcome::Timeout);
                }
                match unsafe { WaitForSingleObject(child.as_raw_handle(), 25) } {
                    WAIT_TIMEOUT => (),
                    WAIT_OBJECT_0 if detached_children || active(job.as_raw_handle())? == 0 => {
                        let mut code = 0;
                        if unsafe { GetExitCodeProcess(child.as_raw_handle(), &mut code) } == 0 {
                            break Err(io::Error::last_os_error());
                        }
                        break Ok(Outcome::Exit(code));
                    }
                    WAIT_OBJECT_0 => thread::sleep(Duration::from_millis(25)),
                    _ => break Err(io::Error::last_os_error()),
                }
            }
        })();
        if !matches!(result, Ok(Outcome::Exit(_))) {
            before_kill();
        }
        let result = result.and_then(|outcome| {
            if detached_children
                && matches!(outcome, Outcome::Timeout | Outcome::Aborted)
                && unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(outcome)
        });
        drop(job);
        finished.store(true, Ordering::Release);
        let out = out
            .join()
            .map_err(|_| io::Error::other("stdout reader panicked"))?;
        let err = err
            .join()
            .map_err(|_| io::Error::other("stderr reader panicked"))?;
        let result = result?;
        out.and(err)?;
        Ok(result)
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn quotes_windows_arguments() {
        assert_eq!(quote_arg(""), "\"\"");
        assert_eq!(quote_arg(r#"C:\some dir\"#), r#""C:\some dir\\""#);
        assert_eq!(quote_arg("a\"b"), "\"a\\\"b\"");
    }

    pub fn powershell() -> String {
        system_program(r"WindowsPowerShell\v1.0\powershell.exe")
            .to_string_lossy()
            .into()
    }

    #[test]
    fn captures_chinese_in_utf8_and_gbk() {
        let lines = Mutex::new(Vec::new());
        let result = run(Invocation::Direct(&powershell(), &[
            "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(),
            "$s=[string][char]0x4E2D+[char]0x6587; [Console]::OutputEncoding=[Text.Encoding]::UTF8; [Console]::WriteLine($s); [Console]::OutputEncoding=[Text.Encoding]::GetEncoding(936); [Console]::Error.WriteLine($s)".into(),
        ]), None, Duration::from_secs(15), false, &AtomicBool::new(false),
        |level, line| lines.lock().unwrap().push((level.to_string(), line.to_string()))).unwrap();
        assert_eq!(result, Outcome::Exit(0));
        let lines = lines.into_inner().unwrap();
        assert!(
            lines.contains(&("stdout".into(), "中文".into())),
            "{lines:?}"
        );
        assert!(
            lines.contains(&("stderr".into(), "中文".into())),
            "{lines:?}"
        );
    }

    fn tree_test(abort: bool, detached_children: bool) {
        let handles = Mutex::new(Vec::new());
        let cancel = AtomicBool::new(false);
        let mut captured = false;
        let result = run_observed(Invocation::Direct(&powershell(), &[
            "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(),
            "$p=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 120' -NoNewWindow -PassThru; Write-Output ('tree:'+$PID+':'+$p.Id); Start-Sleep -Seconds 120".into(),
        ]), None, Duration::from_secs(8), detached_children, &cancel, |_, line| {
            if let Some(pids) = line.strip_prefix("tree:") {
                for pid in pids.split(':') {
                    let handle = unsafe { OpenProcess(0x00100000, 0, pid.parse().unwrap()) };
                    assert!(!handle.is_null());
                    handles.lock().unwrap().push(unsafe { OwnedHandle::from_raw_handle(handle) });
                }
                if abort { cancel.store(true, Ordering::Release); }
            }
        }, || {
            let handles = handles.lock().unwrap();
            assert_eq!(handles.len(), 2);
            assert!(handles.iter().all(|h|unsafe{WaitForSingleObject(h.as_raw_handle(),0)} == WAIT_TIMEOUT));
            captured = true;
        }).unwrap();
        assert!(captured);
        assert_eq!(
            result,
            if abort {
                Outcome::Aborted
            } else {
                Outcome::Timeout
            }
        );
        let handles = handles.into_inner().unwrap();
        assert_eq!(handles.len(), 2);
        for handle in handles {
            assert_eq!(
                unsafe { WaitForSingleObject(handle.as_raw_handle(), 3000) },
                WAIT_OBJECT_0
            );
        }
    }

    #[test]
    fn timeout_kills_parent_and_grandchild() {
        tree_test(false, false);
    }

    #[test]
    fn abort_kills_parent_and_grandchild() {
        tree_test(true, false);
    }

    #[test]
    fn detached_mode_still_cleans_up_on_timeout_and_abort() {
        tree_test(false, true);
        tree_test(true, true);
    }

    #[test]
    fn detached_mode_returns_while_descendant_holds_output_open() {
        let child = Mutex::new(None);
        let result = run(Invocation::Direct(&powershell(), &[
            "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(),
            "$p=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep -Seconds 15' -NoNewWindow -PassThru; [Console]::Write([string]$p.Id); exit 7".into(),
        ]), None, Duration::from_secs(8), true, &AtomicBool::new(false), |_, line| {
            if let Ok(pid) = line.parse() {
                let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_TERMINATE, 0, pid) };
                if !handle.is_null() {
                    *child.lock().unwrap() = Some(unsafe { OwnedHandle::from_raw_handle(handle) });
                }
            }
        });
        let child = child
            .into_inner()
            .unwrap()
            .expect("missing descendant handle");
        let state = unsafe { WaitForSingleObject(child.as_raw_handle(), 0) };
        unsafe { TerminateProcess(child.as_raw_handle(), 1) };
        assert_eq!(state, WAIT_TIMEOUT);
        assert_eq!(result.unwrap(), Outcome::Exit(7));
    }
}
