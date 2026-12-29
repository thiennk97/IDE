#![allow(dead_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

/// Isolated temporary directory (like RSpec's `Dir.mktmpdir` per example).
pub struct TempWorkspace {
    _dir: TempDir,
    pub root: PathBuf,
}

impl TempWorkspace {
    pub fn new() -> Self {
        let dir = TempDir::new().expect("failed to create temp workspace");
        let root = dir.path().to_path_buf();
        Self { _dir: dir, root }
    }

    pub fn root_str(&self) -> String {
        self.root.to_string_lossy().to_string()
    }

    pub fn path(&self, rel: &str) -> PathBuf {
        self.root.join(rel)
    }

    pub fn path_str(&self, rel: &str) -> String {
        self.path(rel).to_string_lossy().to_string()
    }

    pub fn write(&self, rel: &str, content: &str) -> PathBuf {
        let p = self.path(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("create_dir_all failed");
        }
        fs::write(&p, content).expect("write failed");
        p
    }

    pub fn write_bytes(&self, rel: &str, bytes: &[u8]) -> PathBuf {
        let p = self.path(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).expect("create_dir_all failed");
        }
        fs::write(&p, bytes).expect("write_bytes failed");
        p
    }

    pub fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.path(rel)).expect("read_to_string failed")
    }

    pub fn exists(&self, rel: &str) -> bool {
        self.path(rel).exists()
    }

    pub fn remove(&self, rel: &str) {
        let p = self.path(rel);
        if p.is_dir() {
            fs::remove_dir_all(p).expect("remove_dir_all failed");
        } else if p.exists() {
            fs::remove_file(p).expect("remove_file failed");
        }
    }
}

/// Isolated real Git repository inside a TempDir for end-to-end Git specs.
pub struct TempGitRepo {
    pub ws: TempWorkspace,
}

impl TempGitRepo {
    pub fn new() -> Self {
        let ws = TempWorkspace::new();
        let repo = Self { ws };
        repo.git(&["init", "-b", "main"]);
        repo.git(&["config", "user.name", "MatchBox Test"]);
        repo.git(&["config", "user.email", "test@matchbox.local"]);
        repo.git(&["config", "core.autocrlf", "false"]);
        repo
    }

    pub fn root(&self) -> &Path {
        &self.ws.root
    }

    pub fn root_str(&self) -> String {
        self.ws.root_str()
    }

    pub fn path(&self, rel: &str) -> PathBuf {
        self.ws.path(rel)
    }

    pub fn path_str(&self, rel: &str) -> String {
        self.ws.path_str(rel)
    }

    pub fn write(&self, rel: &str, content: &str) -> PathBuf {
        self.ws.write(rel, content)
    }

    pub fn read(&self, rel: &str) -> String {
        self.ws.read(rel)
    }

    pub fn exists(&self, rel: &str) -> bool {
        self.ws.exists(rel)
    }

    pub fn remove(&self, rel: &str) {
        self.ws.remove(rel)
    }

    pub fn git(&self, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(self.root())
            .args(args)
            .output()
            .expect("failed to execute git");
        if !out.status.success() {
            panic!(
                "git {:?} failed (status {:?}):\nstdout: {}\nstderr: {}",
                args,
                out.status.code(),
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
        }
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    pub fn commit_file(&self, rel: &str, content: &str, msg: &str) -> String {
        self.write(rel, content);
        self.git(&["add", "--", rel]);
        self.git(&["commit", "-m", msg]);
        self.git(&["rev-parse", "HEAD"]).trim().to_string()
    }
}
