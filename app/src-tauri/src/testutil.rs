//! 测试专用的小工具。
//!
//! 临时目录一律用 [`TempDir`]：离开作用域自动删。以前各测试模块自己
//! `std::env::temp_dir().join(...)` 再手工 `remove_dir_all`，一旦断言失败、
//! 提前 return，或者 SQLite 还占着文件（Windows 上删不掉），就会往 `%TEMP%`
//! 里堆 `tiku-*`。统一成带 `Drop` 的守卫后，至少不会因为“忘了写清理”而泄漏。
//!
//! 注意声明顺序：如果同一个作用域里还有 `Db`/`Connection`，先声明 `TempDir`、
//! 后声明连接。Rust 按声明逆序析构，连接会先释放，守卫再删目录才能成功。

use std::path::{Path, PathBuf};

pub struct TempDir(PathBuf);

impl TempDir {
    /// 在系统临时目录下建一个 `<prefix>-<uuid>` 并返回守卫。
    pub fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        // 建目录失败就让后续写入自己报错，别在构造器里 panic 掩盖真实原因
        let _ = std::fs::create_dir_all(&path);
        Self(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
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

impl std::fmt::Display for TempDir {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.display().fmt(f)
    }
}
