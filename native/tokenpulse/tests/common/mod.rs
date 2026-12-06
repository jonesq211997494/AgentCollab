//! 集成测试共用的小工具。

use std::path::{Path, PathBuf};

/// 测试用的临时目录 `$TMPDIR/tokenpulse-<name>-<进程号>`：建好时是空的，离开作用域时删掉
/// （测试失败、panic 时也删），免得每跑一次测试就在临时目录里留下一堆文件。
/// 当 `&Path` 用；要 `PathBuf` 时用 `to_path_buf()`。
pub struct TempDir(PathBuf);

impl TempDir {
    pub fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("tokenpulse-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
}

impl std::ops::Deref for TempDir {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for TempDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
