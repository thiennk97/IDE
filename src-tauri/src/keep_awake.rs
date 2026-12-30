use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub trait WakeLockBackend: Send + Sync {
    fn acquire(&self) -> Result<(), String>;
    fn release(&self);
}

#[cfg(target_os = "macos")]
mod platform {
    use super::WakeLockBackend;
    use std::io::ErrorKind;
    use std::process::{Child, Command, Stdio};
    use std::sync::Mutex;

    pub struct MacWakeLock {
        child: Mutex<Option<Child>>,
    }

    impl MacWakeLock {
        pub fn new() -> Self {
            Self {
                child: Mutex::new(None),
            }
        }

        fn spawn_caffeinate() -> Result<Child, String> {
            let pid = std::process::id().to_string();
            let make_cmd = |program: &str| {
                let mut cmd = Command::new(program);
                crate::deps::configure_std_command(&mut cmd);
                cmd.args(["-i", "-w", &pid])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                cmd
            };

            match make_cmd("/usr/bin/caffeinate").spawn() {
                Ok(child) => Ok(child),
                Err(err) if err.kind() == ErrorKind::NotFound => make_cmd("caffeinate")
                    .spawn()
                    .map_err(|e| format!("failed to spawn caffeinate: {}", e)),
                Err(err) => Err(format!("failed to spawn /usr/bin/caffeinate: {}", err)),
            }
        }
    }

    impl WakeLockBackend for MacWakeLock {
        fn acquire(&self) -> Result<(), String> {
            let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ref mut existing) = *slot {
                if matches!(existing.try_wait(), Ok(None)) {
                    return Ok(());
                }
            }
            let child = Self::spawn_caffeinate()?;
            *slot = Some(child);
            Ok(())
        }

        fn release(&self) {
            let mut slot = self.child.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut child) = slot.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    impl Drop for MacWakeLock {
        fn drop(&mut self) {
            self.release();
        }
    }

    pub fn default_backend() -> MacWakeLock {
        MacWakeLock::new()
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::WakeLockBackend;
    use std::sync::mpsc;
    use std::sync::Mutex;
    use std::thread::{self, JoinHandle};

    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(es_flags: u32) -> u32;
    }

    pub struct WindowsWakeLock {
        worker: Mutex<Option<(mpsc::Sender<()>, JoinHandle<()>)>>,
    }

    impl WindowsWakeLock {
        pub fn new() -> Self {
            Self {
                worker: Mutex::new(None),
            }
        }
    }

    impl WakeLockBackend for WindowsWakeLock {
        fn acquire(&self) -> Result<(), String> {
            let mut slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
            if slot.is_some() {
                return Ok(());
            }

            let (init_tx, init_rx) = mpsc::channel::<Result<(), String>>();
            let (stop_tx, stop_rx) = mpsc::channel::<()>();

            let handle = thread::Builder::new()
                .name("matchbox-keep-awake".to_string())
                .spawn(move || {
                    let prev =
                        unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
                    if prev == 0 {
                        let _ = init_tx.send(Err(
                            "SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) failed"
                                .to_string(),
                        ));
                        return;
                    }
                    let _ = init_tx.send(Ok(()));
                    let _ = stop_rx.recv();
                    unsafe {
                        let _ = SetThreadExecutionState(ES_CONTINUOUS);
                    }
                })
                .map_err(|e| format!("failed to spawn keep-awake thread: {}", e))?;

            match init_rx.recv() {
                Ok(Ok(())) => {
                    *slot = Some((stop_tx, handle));
                    Ok(())
                }
                Ok(Err(err)) => {
                    drop(stop_tx);
                    let _ = handle.join();
                    Err(err)
                }
                Err(_) => {
                    drop(stop_tx);
                    let _ = handle.join();
                    Err("keep-awake thread exited unexpectedly".to_string())
                }
            }
        }

        fn release(&self) {
            let mut slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((stop_tx, handle)) = slot.take() {
                let _ = stop_tx.send(());
                drop(stop_tx);
                let _ = handle.join();
            }
        }
    }

    impl Drop for WindowsWakeLock {
        fn drop(&mut self) {
            self.release();
        }
    }

    pub fn default_backend() -> WindowsWakeLock {
        WindowsWakeLock::new()
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    use super::WakeLockBackend;

    pub struct NoopWakeLock;

    impl WakeLockBackend for NoopWakeLock {
        fn acquire(&self) -> Result<(), String> {
            Ok(())
        }

        fn release(&self) {}
    }

    pub fn default_backend() -> NoopWakeLock {
        NoopWakeLock
    }
}

#[derive(Default)]
struct KeepAwakeInner {
    active_count: usize,
    held: bool,
    epoch: u64,
}

pub struct KeepAwakeManager {
    inner: Mutex<KeepAwakeInner>,
    backend: Box<dyn WakeLockBackend>,
}

impl KeepAwakeManager {
    pub fn new() -> Self {
        Self::with_backend(Box::new(platform::default_backend()))
    }

    pub fn with_backend(backend: Box<dyn WakeLockBackend>) -> Self {
        Self {
            inner: Mutex::new(KeepAwakeInner::default()),
            backend,
        }
    }

    pub fn acquire(self: &Arc<Self>) -> KeepAwakeGuard {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.active_count = inner.active_count.saturating_add(1);
        let epoch = inner.epoch;
        if !inner.held {
            match self.backend.acquire() {
                Ok(()) => inner.held = true,
                Err(e) => eprintln!("[keep-awake] failed to prevent idle sleep: {}", e),
            }
        }
        KeepAwakeGuard {
            manager: Arc::clone(self),
            epoch,
            released: AtomicBool::new(false),
        }
    }

    fn release_one(&self, guard_epoch: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard_epoch != inner.epoch {
            return;
        }
        inner.active_count = inner.active_count.saturating_sub(1);
        if inner.active_count == 0 && inner.held {
            inner.held = false;
            self.backend.release();
        }
    }

    pub fn release_all_sync(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.epoch = inner.epoch.wrapping_add(1);
        inner.active_count = 0;
        if inner.held {
            inner.held = false;
            self.backend.release();
        }
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_count
    }

    pub fn is_awake(&self) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).held
    }
}

impl Default for KeepAwakeManager {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for KeepAwakeManager {
    fn drop(&mut self) {
        self.release_all_sync();
    }
}

pub struct KeepAwakeGuard {
    manager: Arc<KeepAwakeManager>,
    epoch: u64,
    released: AtomicBool,
}

impl Drop for KeepAwakeGuard {
    fn drop(&mut self) {
        if !self.released.swap(true, Ordering::SeqCst) {
            self.manager.release_one(self.epoch);
        }
    }
}
