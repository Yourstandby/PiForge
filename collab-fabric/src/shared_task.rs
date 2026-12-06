// shared_task.rs — SuperBrain Fabric 协作层（纯 std，零第三方依赖）
//
// 三条硬约束的落点：
//   1. 零 token —— 数据只在共享内存 / TCP 帧里，LLM 上下文只出现 status/assigned_to/task_type/result_ptr。
//   2. 36 字节指针 —— Ptr36 定长编解码，无 serde。
//   3. A/B/C 三种网络模式 —— 同一份代码，只换 bind/peer 两个配置值。
#![allow(dead_code)]

use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// ============================================================
// 0. 时间 / 日志
// ============================================================

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Windows 默认定时器粒度 ~15.6ms，会让 sub_ms 失去意义；提到 1ms（零依赖）。
#[cfg(windows)]
pub fn raise_timer_resolution() {
    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(period: u32) -> u32;
    }
    unsafe {
        timeBeginPeriod(1);
    }
}

#[cfg(unix)]
pub fn raise_timer_resolution() {}

pub fn log(tag: &str, msg: &str) {
    println!("{} {:<2} {}", now_ms(), tag, msg);
}

// ============================================================
// 1. 36 字节指针
// ============================================================

pub const PTR_LEN: usize = 36;

/// 定长 36 字节指针：node(8)+region(4)+off(8)+len(4)+crc(4)+seq(4)+tag(4)
///
/// 跨机器场景下它是“远程对象句柄”：解引用 = 本地 mmap 直读（同机）
/// 或一次 TCP 取件（跨机）。语义上不再进 tokenizer。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Ptr36 {
    pub node: u64,
    pub region: u32,
    pub off: u64,
    pub len: u32,
    pub crc: u32,
    pub seq: u32,
    pub tag: u32,
}

impl Ptr36 {
    pub const fn null() -> Self {
        Ptr36 { node: 0, region: 0, off: 0, len: 0, crc: 0, seq: 0, tag: 0 }
    }

    pub fn is_null(&self) -> bool {
        self.node == 0 && self.off == 0 && self.len == 0
    }

    pub fn to_bytes(&self) -> [u8; PTR_LEN] {
        let mut b = [0u8; PTR_LEN];
        b[0..8].copy_from_slice(&self.node.to_le_bytes());
        b[8..12].copy_from_slice(&self.region.to_le_bytes());
        b[12..20].copy_from_slice(&self.off.to_le_bytes());
        b[20..24].copy_from_slice(&self.len.to_le_bytes());
        b[24..28].copy_from_slice(&self.crc.to_le_bytes());
        b[28..32].copy_from_slice(&self.seq.to_le_bytes());
        b[32..36].copy_from_slice(&self.tag.to_le_bytes());
        b
    }

    pub fn from_bytes(b: &[u8]) -> Self {
        let g = |a: usize, n: usize| -> u64 {
            let mut v = [0u8; 8];
            v[..n].copy_from_slice(&b[a..a + n]);
            u64::from_le_bytes(v)
        };
        Ptr36 {
            node: g(0, 8),
            region: g(8, 4) as u32,
            off: g(12, 8),
            len: g(20, 4) as u32,
            crc: g(24, 4) as u32,
            seq: g(28, 4) as u32,
            tag: g(32, 4) as u32,
        }
    }

    pub fn to_hex(&self) -> String {
        self.to_bytes().iter().map(|b| format!("{:02x}", b)).collect()
    }

    pub fn from_hex(s: &str) -> Option<Self> {
        let s = s.trim();
        if s.len() != PTR_LEN * 2 {
            return None;
        }
        let mut raw = [0u8; PTR_LEN];
        for i in 0..PTR_LEN {
            raw[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
        }
        Some(Self::from_bytes(&raw))
    }
}

// ============================================================
// 2. crc32（IEEE，无 crate）
// ============================================================

const fn crc_table() -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}

static CRC_TABLE: [u32; 256] = crc_table();

pub fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xFFFF_FFFFu32;
    for &b in data {
        c = CRC_TABLE[((c ^ b as u32) & 0xFF) as usize] ^ (c >> 8);
    }
    c ^ 0xFFFF_FFFF
}

pub fn fnv1a64(s: &str) -> u64 {
    let mut h = 0xCBF2_9CE4_8422_2325u64;
    for &b in s.as_bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    h
}

// ============================================================
// 3. 共享内存 FFI（Windows: CreateFileMappingW / Unix: shm_open）
// ============================================================

pub mod ffi {
    use std::io;

    pub struct Map {
        pub ptr: *mut u8,
        pub size: usize,
        pub handle: usize,
    }

    #[cfg(windows)]
    mod imp {
        use super::*;
        use std::os::raw::{c_int, c_void};

        type Handle = *mut c_void;

        #[link(name = "kernel32")]
        extern "system" {
            fn CreateFileMappingW(h: Handle, sa: *mut c_void, protect: u32, hi: u32, lo: u32, name: *const u16) -> Handle;
            fn OpenFileMappingW(access: u32, inherit: c_int, name: *const u16) -> Handle;
            fn MapViewOfFile(h: Handle, access: u32, off_hi: u32, off_lo: u32, len: usize) -> *mut c_void;
            fn UnmapViewOfFile(addr: *const c_void) -> c_int;
            fn CloseHandle(h: Handle) -> c_int;
        }

        const PAGE_READWRITE: u32 = 0x04;
        const FILE_MAP_ALL_ACCESS: u32 = 0x000F_001F;

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }

        /// 页文件后端（纯 RAM，不落盘）命名共享内存。
        pub fn create(name: &str, size: usize) -> io::Result<Map> {
            let w = wide(name);
            unsafe {
                let h = CreateFileMappingW(
                    usize::MAX as Handle,
                    std::ptr::null_mut(),
                    PAGE_READWRITE,
                    (size >> 32) as u32,
                    (size & 0xFFFF_FFFF) as u32,
                    w.as_ptr(),
                );
                if h.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let p = MapViewOfFile(h, FILE_MAP_ALL_ACCESS, 0, 0, size);
                if p.is_null() {
                    let e = io::Error::last_os_error();
                    CloseHandle(h);
                    return Err(e);
                }
                Ok(Map { ptr: p as *mut u8, size, handle: h as usize })
            }
        }

        pub fn open(name: &str) -> io::Result<Map> {
            let w = wide(name);
            unsafe {
                let h = OpenFileMappingW(FILE_MAP_ALL_ACCESS, 0, w.as_ptr());
                if h.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let p = MapViewOfFile(h, FILE_MAP_ALL_ACCESS, 0, 0, 0);
                if p.is_null() {
                    let e = io::Error::last_os_error();
                    CloseHandle(h);
                    return Err(e);
                }
                Ok(Map { ptr: p as *mut u8, size: 0, handle: h as usize })
            }
        }

        pub fn close(m: &Map) {
            unsafe {
                UnmapViewOfFile(m.ptr as *const c_void);
                CloseHandle(m.handle as Handle);
            }
        }
    }

    #[cfg(unix)]
    mod imp {
        use super::*;
        use std::ffi::CString;
        use std::os::raw::{c_char, c_int, c_void};

        extern "C" {
            fn shm_open(name: *const c_char, oflag: c_int, mode: u32) -> c_int;
            fn ftruncate(fd: c_int, len: i64) -> c_int;
            fn lseek(fd: c_int, off: i64, whence: c_int) -> i64;
            fn mmap(addr: *mut c_void, len: usize, prot: c_int, flags: c_int, fd: c_int, off: i64) -> *mut c_void;
            fn munmap(addr: *mut c_void, len: usize) -> c_int;
            fn close(fd: c_int) -> c_int;
        }

        const O_CREAT: c_int = 0o100;
        const O_RDWR: c_int = 0o2;
        const PROT_RW: c_int = 0x1 | 0x2;
        const MAP_SHARED: c_int = 0x01;
        const SEEK_END: c_int = 2;

        fn norm(name: &str) -> String {
            if name.starts_with('/') { name.to_string() } else { format!("/{}", name) }
        }

        fn open_impl(name: &str, size: usize, create: bool) -> io::Result<Map> {
            let c = CString::new(norm(name)).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bad name"))?;
            unsafe {
                let flags = if create { O_CREAT | O_RDWR } else { O_RDWR };
                let fd = shm_open(c.as_ptr(), flags, 0o600);
                if fd < 0 {
                    return Err(io::Error::last_os_error());
                }
                let mut sz = size as i64;
                if create {
                    if ftruncate(fd, sz) != 0 {
                        let e = io::Error::last_os_error();
                        close(fd);
                        return Err(e);
                    }
                } else {
                    sz = lseek(fd, 0, SEEK_END);
                    if sz <= 0 {
                        let e = io::Error::last_os_error();
                        close(fd);
                        return Err(e);
                    }
                }
                let p = mmap(std::ptr::null_mut(), sz as usize, PROT_RW, MAP_SHARED, fd, 0);
                close(fd);
                if p as isize == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(Map { ptr: p as *mut u8, size: sz as usize, handle: 0 })
            }
        }

        pub fn create(name: &str, size: usize) -> io::Result<Map> {
            open_impl(name, size, true)
        }

        pub fn open(name: &str) -> io::Result<Map> {
            open_impl(name, 0, false)
        }

        pub fn close(m: &Map) {
            unsafe {
                munmap(m.ptr as *mut c_void, m.size);
            }
        }
    }

    pub use imp::{close, create, open};
}

// ============================================================
// 4. 共享内存区域（分布式 RAM 的载体）
// ============================================================

const ARENA_MAGIC: u64 = 0x5342_4641_4230_3031; // "SBFAB001"
const DATA_OFF: u64 = 4096;
const OFF_MAGIC: usize = 0;
const OFF_SIZE: usize = 8;
const OFF_BUMP: usize = 16;
const OFF_SEQ: usize = 24;

pub struct Arena {
    map: ffi::Map,
    name: String,
    size: usize,
}

unsafe impl Send for Arena {}
unsafe impl Sync for Arena {}

unsafe fn rd_u64(p: *const u8) -> u64 {
    u64::from_le_bytes(std::ptr::read_unaligned(p as *const [u8; 8]))
}

unsafe fn wr_u64(p: *mut u8, v: u64) {
    std::ptr::write_unaligned(p as *mut [u8; 8], v.to_le_bytes());
}

impl Arena {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn size(&self) -> usize {
        self.size
    }

    fn bump(&self) -> &AtomicU64 {
        unsafe { &*(self.map.ptr.add(OFF_BUMP) as *const AtomicU64) }
    }

    fn seq(&self) -> &AtomicU64 {
        unsafe { &*(self.map.ptr.add(OFF_SEQ) as *const AtomicU64) }
    }

    /// 创建或复用本节点的共享 RAM 区域。
    ///
    /// 复用而非重置：重启 A 时若对端已映射本区域，重置 header 会让对端读到错位数据。
    /// 仅当对象不存在 / header 损坏 / 已用掉一半容量时才重新初始化。
    pub fn create(name: &str, size: usize) -> io::Result<Arena> {
        let map = ffi::create(name, size)?;
        let a = Arena { map, name: name.to_string(), size };
        unsafe {
            let magic = rd_u64(a.map.ptr.add(OFF_MAGIC));
            let bump = rd_u64(a.map.ptr.add(OFF_BUMP));
            let old_size = rd_u64(a.map.ptr.add(OFF_SIZE)) as usize;
            let reuse = magic == ARENA_MAGIC
                && old_size == size
                && bump >= DATA_OFF
                && bump < (size as u64) / 2;
            if !reuse {
                wr_u64(a.map.ptr.add(OFF_MAGIC), ARENA_MAGIC);
                wr_u64(a.map.ptr.add(OFF_SIZE), size as u64);
                wr_u64(a.map.ptr.add(OFF_BUMP), DATA_OFF);
                wr_u64(a.map.ptr.add(OFF_SEQ), 0);
            } else {
                log("shm", &format!("reuse arena {} bump={}", name, bump));
            }
        }
        Ok(a)
    }

    /// 打开已存在的区域（同机另一进程 → 真·共享 RAM，零拷贝直读）。
    pub fn open(name: &str) -> io::Result<Arena> {
        let map = ffi::open(name)?;
        let size = unsafe { rd_u64(map.ptr.add(OFF_SIZE)) } as usize;
        let magic = unsafe { rd_u64(map.ptr.add(OFF_MAGIC)) };
        if magic != ARENA_MAGIC || size == 0 {
            let a = Arena { map, name: name.to_string(), size: 0 };
            ffi::close(&a.map);
            return Err(io::Error::new(ErrorKind::InvalidData, "bad arena header"));
        }
        Ok(Arena { map, name: name.to_string(), size })
    }

    /// 写入数据，返回 36 字节指针。bump 分配（单写者 + CAS）。
    pub fn put(&self, data: &[u8]) -> io::Result<Ptr36> {
        let need = ((data.len() as u64) + 4 + 7) & !7u64;
        let off = loop {
            let cur = self.bump().load(Ordering::SeqCst);
            let next = cur + need;
            if next > self.size as u64 {
                return Err(io::Error::new(ErrorKind::OutOfMemory, "arena full"));
            }
            if self
                .bump()
                .compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                break cur;
            }
        };
        unsafe {
            let base = self.map.ptr.add(off as usize);
            std::ptr::copy_nonoverlapping(data.as_ptr(), base.add(4), data.len());
            // 先拷数据，再以 SeqCst 发布长度：读者先看到 len 才能读到完整内容
            let atom = &*(base as *const AtomicU32);
            atom.store(data.len() as u32, Ordering::SeqCst);
        }
        let seq = self.seq().fetch_add(1, Ordering::SeqCst) as u32;
        Ok(Ptr36 {
            node: 0, // 由 Node 填充
            region: 0,
            off,
            len: data.len() as u32,
            crc: crc32(data),
            seq,
            tag: 0,
        })
    }

    /// 按指针直读（同机零拷贝路径）。
    pub fn get(&self, p: &Ptr36) -> Option<Vec<u8>> {
        if p.off < DATA_OFF || p.off as usize + 4 > self.size {
            return None;
        }
        unsafe {
            let base = self.map.ptr.add(p.off as usize);
            let atom = &*(base as *const AtomicU32);
            let len = atom.load(Ordering::SeqCst);
            if len == 0 || len > 64 * 1024 * 1024 || len != p.len {
                return None;
            }
            if p.off as usize + 4 + len as usize > self.size {
                return None;
            }
            let mut v = vec![0u8; len as usize];
            std::ptr::copy_nonoverlapping(base.add(4), v.as_mut_ptr(), len as usize);
            if crc32(&v) != p.crc {
                return None;
            }
            Some(v)
        }
    }
}

pub fn arena_name(ctx: &str, node: &str) -> String {
    #[cfg(windows)]
    {
        format!("sbf.{}.{}", ctx, node)
    }
    #[cfg(unix)]
    {
        format!("/sbf.{}.{}", ctx, node)
    }
}

// ============================================================
// 5. KV（控制平面，权威副本在 hub 进程内 + Condvar 事件）
// ============================================================

pub const VAL_LEN: usize = 128;
pub const KEY_LEN: usize = 24;

#[derive(Clone, Copy)]
pub struct KvSlot {
    pub val: [u8; VAL_LEN],
    pub ver: u64,
    pub ts: u64,
}

pub struct KvStore {
    inner: Mutex<HashMap<String, KvSlot>>,
    cv: Condvar,
}

impl KvStore {
    pub fn new() -> KvStore {
        KvStore { inner: Mutex::new(HashMap::new()), cv: Condvar::new() }
    }

    pub fn get(&self, k: &str) -> Option<KvSlot> {
        self.inner.lock().unwrap().get(k).copied()
    }

    pub fn reinit(&self, k: &str, val: [u8; VAL_LEN]) -> u64 {
        let mut g = self.inner.lock().unwrap();
        let ver = g.get(k).map(|s| s.ver).unwrap_or(0) + 1;
        g.insert(k.to_string(), KvSlot { val, ver, ts: now_ms() });
        self.cv.notify_all();
        ver
    }

    /// CAS 写入：expect=None 为强制写。
    pub fn cas(&self, k: &str, val: [u8; VAL_LEN], expect: Option<u64>) -> Result<u64, u64> {
        let mut g = self.inner.lock().unwrap();
        let cur = g.get(k).map(|s| s.ver);
        if let Some(e) = expect {
            let now_ver = cur.unwrap_or(0);
            if now_ver != e {
                return Err(now_ver);
            }
        }
        let ver = cur.unwrap_or(0) + 1;
        g.insert(k.to_string(), KvSlot { val, ver, ts: now_ms() });
        drop(g);
        self.cv.notify_all();
        Ok(ver)
    }

    /// 事件等待：ver 超过 since 立即返回；否则最多阻塞 timeout。
    pub fn wait(&self, k: &str, since: u64, timeout: Duration) -> Option<KvSlot> {
        let start = std::time::Instant::now();
        let mut g = self.inner.lock().unwrap();
        loop {
            if let Some(s) = g.get(k) {
                if s.ver > since {
                    return Some(*s);
                }
            }
            let left = match timeout.checked_sub(start.elapsed()) {
                Some(d) => d,
                None => return None,
            };
            if left.is_zero() {
                return None;
            }
            let (ng, _t) = self.cv.wait_timeout(g, left).unwrap();
            g = ng;
        }
    }
}

pub fn key_bytes(k: &str) -> [u8; KEY_LEN] {
    let mut b = [0u8; KEY_LEN];
    let raw = k.as_bytes();
    let n = raw.len().min(KEY_LEN);
    b[..n].copy_from_slice(&raw[..n]);
    b
}

pub fn key_str(b: &[u8]) -> String {
    let n = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..n]).to_string()
}

// ============================================================
// 6. task_state（唯一进 LLM 上下文的东西）
// ============================================================

pub const ST_PENDING: u8 = 0;
pub const ST_RUNNING: u8 = 1;
pub const ST_DONE: u8 = 2;
pub const ST_FAILED: u8 = 3;

pub const K_TASK: &str = "task_state";
pub const K_HB: &str = "hb";

#[derive(Clone, Copy, Debug)]
pub struct TaskState {
    pub status: u8,
    pub assigned: [u8; 4],
    pub tt: [u8; 16],
    pub input: Ptr36,
    pub result: Ptr36,
    pub err: [u8; 10],
    pub updated: u64,
}

impl TaskState {
    pub fn pending(assigned: &str, tt: &str, input: Ptr36) -> TaskState {
        TaskState {
            status: ST_PENDING,
            assigned: pad4(assigned),
            tt: pad16(tt),
            input,
            result: Ptr36::null(),
            err: [0u8; 10],
            updated: now_ms(),
        }
    }

    pub fn assigned_name(&self) -> String {
        cstr(&self.assigned)
    }

    pub fn task_type(&self) -> String {
        cstr(&self.tt)
    }

    pub fn err_name(&self) -> String {
        cstr(&self.err)
    }

    pub fn encode(&self) -> [u8; VAL_LEN] {
        let mut v = [0u8; VAL_LEN];
        v[0] = 0xA1;
        v[1] = self.status;
        v[2..6].copy_from_slice(&self.assigned);
        v[6..22].copy_from_slice(&self.tt);
        v[22..58].copy_from_slice(&self.input.to_bytes());
        v[58..94].copy_from_slice(&self.result.to_bytes());
        v[94..104].copy_from_slice(&self.err);
        v[104..112].copy_from_slice(&self.updated.to_le_bytes());
        v
    }

    pub fn decode(v: &[u8; VAL_LEN]) -> Option<TaskState> {
        if v[0] != 0xA1 {
            return None;
        }
        let mut assigned = [0u8; 4];
        assigned.copy_from_slice(&v[2..6]);
        let mut tt = [0u8; 16];
        tt.copy_from_slice(&v[6..22]);
        let mut err = [0u8; 10];
        err.copy_from_slice(&v[94..104]);
        let mut ts = [0u8; 8];
        ts.copy_from_slice(&v[104..112]);
        Some(TaskState {
            status: v[1],
            assigned,
            tt,
            input: Ptr36::from_bytes(&v[22..58]),
            result: Ptr36::from_bytes(&v[58..94]),
            err,
            updated: u64::from_le_bytes(ts),
        })
    }

    /// 状态机：只允许 pending→running/done/failed，running→done/failed。禁止回退。
    pub fn transition_ok(from: u8, to: u8) -> bool {
        matches!(
            (from, to),
            (ST_PENDING, ST_RUNNING)
                | (ST_PENDING, ST_DONE)
                | (ST_PENDING, ST_FAILED)
                | (ST_RUNNING, ST_DONE)
                | (ST_RUNNING, ST_FAILED)
        )
    }
}

pub fn status_name(s: u8) -> &'static str {
    match s {
        ST_PENDING => "pending",
        ST_RUNNING => "running",
        ST_DONE => "done",
        ST_FAILED => "failed",
        _ => "unknown",
    }
}

fn pad4(s: &str) -> [u8; 4] {
    let mut b = [0u8; 4];
    let r = s.as_bytes();
    let n = r.len().min(4);
    b[..n].copy_from_slice(&r[..n]);
    b
}

fn pad16(s: &str) -> [u8; 16] {
    let mut b = [0u8; 16];
    let r = s.as_bytes();
    let n = r.len().min(16);
    b[..n].copy_from_slice(&r[..n]);
    b
}

fn cstr(b: &[u8]) -> String {
    let n = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..n]).to_string()
}

pub fn hb_val(ts: u64) -> [u8; VAL_LEN] {
    let mut v = [0u8; VAL_LEN];
    v[124] = HB_MARK;
    v[0..8].copy_from_slice(&ts.to_le_bytes());
    v
}

pub fn hb_ts(v: &[u8; VAL_LEN]) -> Option<u64> {
    if v[124] != HB_MARK {
        return None;
    }
    let mut t = [0u8; 8];
    t.copy_from_slice(&v[0..8]);
    Some(u64::from_le_bytes(t))
}

// ============================================================
// 7. 帧协议
// ============================================================

pub const OP_PING: u8 = 1;
pub const OP_GET_PTR: u8 = 2;
pub const OP_KV_GET: u8 = 3;
pub const OP_KV_SET: u8 = 4;
pub const OP_KV_WAIT: u8 = 5;

pub const R_OK: u8 = 0;
pub const R_MISS: u8 = 1;
pub const R_CONFLICT: u8 = 2;
pub const R_BAD: u8 = 3;
pub const R_NOHUB: u8 = 4;

pub fn write_frame(s: &mut TcpStream, op: u8, payload: &[u8]) -> io::Result<()> {
    let mut buf = Vec::with_capacity(payload.len() + 5);
    buf.extend_from_slice(&((payload.len() + 1) as u32).to_le_bytes());
    buf.push(op);
    buf.extend_from_slice(payload);
    s.write_all(&buf)?;
    s.flush()
}

pub fn read_frame(s: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
    let mut l = [0u8; 4];
    s.read_exact(&mut l)?;
    let n = u32::from_le_bytes(l) as usize;
    if n == 0 || n > 64 * 1024 * 1024 {
        return Err(io::Error::new(ErrorKind::InvalidData, "bad frame size"));
    }
    let mut buf = vec![0u8; n];
    s.read_exact(&mut buf)?;
    let op = buf[0];
    Ok((op, buf[1..].to_vec()))
}

// ============================================================
// 8. 节点（服务端：GET_PTR 永远可用；KV 只有 hub 提供）
// ============================================================

pub struct Node {
    pub cfg: NodeCfg,
    pub arena: Arc<Arena>,
    pub kv: Option<Arc<KvStore>>,
    pub bind_addr: String,
}

impl Node {
    pub fn start(cfg: NodeCfg) -> io::Result<Arc<Node>> {
        let aname = arena_name(&cfg.ctx, &cfg.node);
        let arena = Arc::new(Arena::create(&aname, cfg.arena_mb * 1024 * 1024)?);
        let kv = if cfg.is_hub { Some(Arc::new(KvStore::new())) } else { None };
        let listener = TcpListener::bind(&cfg.bind)?;
        let bind_addr = listener
            .local_addr()
            .map(|a| a.to_string())
            .unwrap_or_else(|_| cfg.bind.clone());
        let node = Arc::new(Node { cfg, arena, kv, bind_addr });
        let n2 = node.clone();
        std::thread::spawn(move || {
            for s in listener.incoming() {
                match s {
                    Ok(s) => {
                        let n3 = n2.clone();
                        std::thread::spawn(move || {
                            let _ = n3.serve(s);
                        });
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        Ok(node)
    }

    fn serve(&self, mut s: TcpStream) -> io::Result<()> {
        s.set_nodelay(true).ok();
        loop {
            let (op, req) = match read_frame(&mut s) {
                Ok(v) => v,
                Err(_) => return Ok(()),
            };
            let resp = self.dispatch(op, &req);
            if write_frame(&mut s, op, &resp).is_err() {
                return Ok(());
            }
        }
    }

    fn dispatch(&self, op: u8, req: &[u8]) -> Vec<u8> {
        match op {
            OP_PING => vec![R_OK],
            OP_GET_PTR => {
                if req.len() < PTR_LEN {
                    return vec![R_BAD];
                }
                match self.arena.get(&Ptr36::from_bytes(&req[..PTR_LEN])) {
                    Some(d) => {
                        let mut v = Vec::with_capacity(d.len() + 1);
                        v.push(R_OK);
                        v.extend_from_slice(&d);
                        v
                    }
                    None => vec![R_MISS],
                }
            }
            OP_KV_GET => {
                let Some(kv) = self.kv.as_ref() else { return vec![R_NOHUB] };
                if req.len() < KEY_LEN {
                    return vec![R_BAD];
                }
                let mut out = vec![0u8; 1 + 8 + VAL_LEN];
                match kv.get(&key_str(&req[..KEY_LEN])) {
                    Some(slot) => {
                        out[0] = R_OK;
                        out[1..9].copy_from_slice(&slot.ver.to_le_bytes());
                        out[9..].copy_from_slice(&slot.val);
                    }
                    None => out[0] = R_MISS,
                }
                out
            }
            OP_KV_SET => {
                let Some(kv) = self.kv.as_ref() else { return vec![R_NOHUB] };
                if req.len() < KEY_LEN + 1 + 8 + VAL_LEN {
                    return vec![R_BAD];
                }
                let key = key_str(&req[..KEY_LEN]);
                let mode = req[KEY_LEN];
                let mut e = [0u8; 8];
                e.copy_from_slice(&req[KEY_LEN + 1..KEY_LEN + 9]);
                let expect = if mode == 0 { None } else { Some(u64::from_le_bytes(e)) };
                let mut val = [0u8; VAL_LEN];
                val.copy_from_slice(&req[KEY_LEN + 9..KEY_LEN + 9 + VAL_LEN]);
                match kv.cas(&key, val, expect) {
                    Ok(ver) => {
                        let mut out = vec![R_OK];
                        out.extend_from_slice(&ver.to_le_bytes());
                        out
                    }
                    Err(cur) => {
                        let mut out = vec![R_CONFLICT];
                        out.extend_from_slice(&cur.to_le_bytes());
                        out
                    }
                }
            }
            OP_KV_WAIT => {
                let Some(kv) = self.kv.as_ref() else { return vec![R_NOHUB] };
                if req.len() < KEY_LEN + 8 + 4 {
                    return vec![R_BAD];
                }
                let key = key_str(&req[..KEY_LEN]);
                let mut sb = [0u8; 8];
                sb.copy_from_slice(&req[KEY_LEN..KEY_LEN + 8]);
                let since = u64::from_le_bytes(sb);
                let mut tb = [0u8; 4];
                tb.copy_from_slice(&req[KEY_LEN + 8..KEY_LEN + 12]);
                let ms = u32::from_le_bytes(tb) as u64;
                let mut out = vec![0u8; 1 + 8 + VAL_LEN];
                match kv.wait(&key, since, Duration::from_millis(ms)) {
                    Some(slot) => {
                        out[0] = R_OK;
                        out[1..9].copy_from_slice(&slot.ver.to_le_bytes());
                        out[9..].copy_from_slice(&slot.val);
                    }
                    None => out[0] = R_MISS,
                }
                out
            }
            _ => vec![R_BAD],
        }
    }
}

// ============================================================
// 9. 客户端（自动重连）
// ============================================================

pub struct Client {
    peer: String,
    stream: Mutex<Option<TcpStream>>,
}

impl Client {
    pub fn new(peer: &str) -> Client {
        Client { peer: peer.to_string(), stream: Mutex::new(None) }
    }

    fn connect(&self) -> io::Result<TcpStream> {
        let addr = self
            .peer
            .to_socket_addrs()?
            .next()
            .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "bad peer addr"))?;
        let s = TcpStream::connect_timeout(&addr, Duration::from_secs(2))?;
        s.set_nodelay(true).ok();
        s.set_read_timeout(Some(Duration::from_secs(30))).ok();
        s.set_write_timeout(Some(Duration::from_secs(5))).ok();
        Ok(s)
    }

    pub fn call(&self, op: u8, req: &[u8]) -> io::Result<(u8, Vec<u8>)> {
        let mut last = io::Error::new(ErrorKind::NotConnected, "no attempt");
        for attempt in 0..2 {
            let mut g = self.stream.lock().unwrap();
            if g.is_none() {
                match self.connect() {
                    Ok(s) => *g = Some(s),
                    Err(e) => {
                        last = e;
                        drop(g);
                        if attempt == 0 {
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        continue;
                    }
                }
            }
            let s = g.as_mut().unwrap();
            let r = write_frame(s, op, req).and_then(|_| read_frame(s));
            match r {
                Ok((rop, payload)) => return Ok((rop, payload)),
                Err(e) => {
                    *g = None;
                    last = e;
                }
            }
        }
        Err(last)
    }

    pub fn ping(&self) -> io::Result<bool> {
        Ok(self.call(OP_PING, &[])?.1.first() == Some(&R_OK))
    }
}

// ============================================================
// 10. Fabric 门面：put/get（指针解引用）+ kv
// ============================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Src {
    Local,
    Shm,
    Tcp,
}

pub struct Fabric {
    pub node: Arc<Node>,
    client: Client,
    peer_arena_cache: Mutex<Option<Arc<Arena>>>,
    self_hash: u64,
    peer_hash: u64,
    peer_node: String,
}

impl Fabric {
    pub fn new(node: Arc<Node>, cfg: &NodeCfg) -> Fabric {
        Fabric {
            client: Client::new(&cfg.peer),
            node,
            peer_arena_cache: Mutex::new(None),
            self_hash: fnv1a64(&cfg.node),
            peer_hash: fnv1a64(&cfg.peer_node),
            peer_node: cfg.peer_node.clone(),
        }
    }

    pub fn self_ptr(&self) -> u64 {
        self.self_hash
    }

    /// 写入本节点共享 RAM，得到 36 字节指针。
    pub fn put(&self, data: &[u8]) -> io::Result<Ptr36> {
        let mut p = self.node.arena.put(data)?;
        p.node = self.self_hash;
        Ok(p)
    }

    pub fn get(&self, p: &Ptr36) -> io::Result<Vec<u8>> {
        self.get_ex(p).map(|(d, _)| d)
    }

    /// 解引用：本节点 → 本地 mmap；同机对端 → 映射对端区域直读（真共享 RAM）；跨机 → TCP 取件。
    pub fn get_ex(&self, p: &Ptr36) -> io::Result<(Vec<u8>, Src)> {
        if p.is_null() {
            return Err(io::Error::new(ErrorKind::InvalidInput, "null ptr"));
        }
        if p.node == self.self_hash {
            return match self.node.arena.get(p) {
                Some(d) => Ok((d, Src::Local)),
                None => Err(io::Error::new(ErrorKind::InvalidData, "local ptr miss")),
            };
        }
        if p.node == self.peer_hash {
            if let Some(a) = self.peer_arena() {
                if let Some(d) = a.get(p) {
                    return Ok((d, Src::Shm));
                }
            }
        }
        let (_op, data) = self.client.call(OP_GET_PTR, &p.to_bytes())?;
        if !data.is_empty() && data[0] == R_OK {
            let data = data[1..].to_vec();
            Ok((data, Src::Tcp))
        } else {
            Err(io::Error::new(ErrorKind::NotFound, "remote ptr miss"))
        }
    }

    fn peer_arena(&self) -> Option<Arc<Arena>> {
        if let Some(a) = self.peer_arena_cache.lock().unwrap().as_ref() {
            return Some(a.clone());
        }
        let aname = arena_name(&self.node.cfg.ctx, &self.peer_node);
        match Arena::open(&aname) {
            Ok(a) => {
                let arc = Arc::new(a);
                *self.peer_arena_cache.lock().unwrap() = Some(arc.clone());
                log("shm", &format!("attached peer arena {}", aname));
                Some(arc)
            }
            Err(_) => None,
        }
    }

    // ---- KV（hub 本地直读；客户端走 TCP）----

    pub fn kv_get(&self, key: &str) -> io::Result<Option<([u8; VAL_LEN], u64)>> {
        if let Some(kv) = self.node.kv.as_ref() {
            return Ok(kv.get(key).map(|s| (s.val, s.ver)));
        }
        // 注意：响应帧的 opcode 只是回显，判定一律看 payload[0]
        let (_op, payload) = self.client.call(OP_KV_GET, &key_bytes(key))?;
        if payload.len() < 1 + 8 + VAL_LEN || payload[0] != R_OK {
            return Ok(None);
        }
        let mut v = [0u8; VAL_LEN];
        v.copy_from_slice(&payload[9..9 + VAL_LEN]);
        let mut ver = [0u8; 8];
        ver.copy_from_slice(&payload[1..9]);
        Ok(Some((v, u64::from_le_bytes(ver))))
    }

    /// Ok(Ok(ver)) 成功；Ok(Err(cur)) CAS 失败；Err 传输失败
    pub fn kv_set(
        &self,
        key: &str,
        val: [u8; VAL_LEN],
        expect: Option<u64>,
    ) -> io::Result<Result<u64, u64>> {
        if let Some(kv) = self.node.kv.as_ref() {
            return Ok(kv.cas(key, val, expect));
        }
        let mut req = Vec::with_capacity(KEY_LEN + 1 + 8 + VAL_LEN);
        req.extend_from_slice(&key_bytes(key));
        match expect {
            None => {
                req.push(0);
                req.extend_from_slice(&0u64.to_le_bytes());
            }
            Some(v) => {
                req.push(1);
                req.extend_from_slice(&v.to_le_bytes());
            }
        }
        req.extend_from_slice(&val);
        let (_st, payload) = self.client.call(OP_KV_SET, &req)?;
        if payload.is_empty() {
            return Err(io::Error::new(ErrorKind::InvalidData, "empty kv resp"));
        }
        let mut ver = [0u8; 8];
        ver.copy_from_slice(&payload[1..9]);
        let v = u64::from_le_bytes(ver);
        match payload[0] {
            R_OK => Ok(Ok(v)),
            R_CONFLICT => Ok(Err(v)),
            other => Err(io::Error::new(ErrorKind::Other, format!("kv_set status {}", other))),
        }
    }

    /// 等待 task_state 变化（hub 上是 Condvar 事件；客户端是短超时的服务端阻塞等待）
    pub fn kv_wait(
        &self,
        key: &str,
        since: u64,
        timeout: Duration,
    ) -> io::Result<Option<([u8; VAL_LEN], u64)>> {
        if let Some(kv) = self.node.kv.as_ref() {
            return Ok(kv.wait(key, since, timeout).map(|s| (s.val, s.ver)));
        }
        let mut req = Vec::with_capacity(KEY_LEN + 12);
        req.extend_from_slice(&key_bytes(key));
        req.extend_from_slice(&since.to_le_bytes());
        req.extend_from_slice(&(timeout.as_millis().min(u32::MAX as u128) as u32).to_le_bytes());
        let (_op, payload) = self.client.call(OP_KV_WAIT, &req)?;
        if payload.len() < 1 + 8 + VAL_LEN || payload[0] != R_OK {
            return Ok(None);
        }
        let mut v = [0u8; VAL_LEN];
        v.copy_from_slice(&payload[9..9 + VAL_LEN]);
        let mut ver = [0u8; 8];
        ver.copy_from_slice(&payload[1..9]);
        Ok(Some((v, u64::from_le_bytes(ver))))
    }

    pub fn hb_key(node: &str) -> String {
        format!("{}_{}", K_HB, node)
    }

    pub fn heartbeat(&self, hb_ms: u64) {
        let key = Self::hb_key(&self.node.cfg.node);
        let _ = self.kv_set(&key, hb_val(now_ms()), None);
        let _ = hb_ms;
    }

    /// 对端心跳年龄（ms）；None = 从未见过
    pub fn peer_hb_age(&self) -> Option<u64> {
        let key = Self::hb_key(&self.peer_node);
        match self.kv_get(&key) {
            Ok(Some((v, _))) => hb_ts(&v).map(|t| now_ms().saturating_sub(t)),
            _ => None,
        }
    }
}

// ============================================================
// 10.5 一键检索匹配（UDP 广播发现，纯 std）
// ============================================================
//
// 免配置互联：
//   · 本机/局域网 —— peer = auto，双方用 UDP 广播 + loopback 互探，按节点名匹配
//   · 跨网/Tailscale —— peer = "b-machine:7788"（MagicDNS 主机名即可，零代码）
//
// 探测端口按节点名散列：disc_port = base + fnv(node) % span
// 这样同机两个进程各占一个端口，不需要 SO_REUSEADDR（std 也没有）。
pub mod disc {
    use super::fnv1a64;
    use std::io;
    use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
    use std::time::{Duration, Instant};

    pub fn port_for(node: &str, base: u16, span: u16) -> u16 {
        let span = span.max(1);
        base + (fnv1a64(node) % span as u64) as u16
    }

    /// 应答线程：收到 SBF1|<ctx>|<want_node> 且 want == 本节点名时，回 SBF2|<node>|<tcp_port>
    pub fn responder(node: String, tcp_port: u16, base: u16, span: u16) -> io::Result<()> {
        let port = port_for(&node, base, span);
        let sock = UdpSocket::bind(("0.0.0.0", port))?;
        let _ = sock.set_broadcast(true);
        std::thread::spawn(move || {
            let mut buf = [0u8; 256];
            loop {
                match sock.recv_from(&mut buf) {
                    Ok((n, from)) => {
                        let msg = String::from_utf8_lossy(&buf[..n]).to_string();
                        if let Some(rest) = msg.strip_prefix("SBF1|") {
                            let mut it = rest.split('|');
                            let _ctx = it.next().unwrap_or("");
                            let want = it.next().unwrap_or("");
                            if want == node {
                                let resp = format!("SBF2|{}|{}", node, tcp_port);
                                let _ = sock.send_to(resp.as_bytes(), from);
                                super::log("disc", &format!("answered {} -> {}", from, resp));
                            }
                        }
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        Ok(())
    }

    /// 探测：广播 + loopback 两条路都试，命中后返回 "<来源IP>:<对端 tcp 端口>"
    pub fn discover(
        ctx: &str,
        peer_node: &str,
        base: u16,
        span: u16,
        timeout_ms: u64,
    ) -> Option<String> {
        let port = port_for(peer_node, base, span);
        let sock = UdpSocket::bind(("0.0.0.0", 0)).ok()?;
        let _ = sock.set_broadcast(true);
        let _ = sock.set_read_timeout(Some(Duration::from_millis(120)));
        let probe = format!("SBF1|{}|{}", ctx, peer_node);
        let targets = [
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)),
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::BROADCAST, port)),
        ];
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut buf = [0u8; 256];
        while Instant::now() < deadline {
            for t in targets.iter() {
                let _ = sock.send_to(probe.as_bytes(), t);
            }
            for _ in 0..2 {
                match sock.recv_from(&mut buf) {
                    Ok((n, from)) => {
                        let msg = String::from_utf8_lossy(&buf[..n]).to_string();
                        if let Some(rest) = msg.strip_prefix("SBF2|") {
                            let mut it = rest.split('|');
                            let node = it.next().unwrap_or("");
                            let tcp_port = it.next().unwrap_or("").parse::<u16>().ok();
                            if node == peer_node {
                                if let Some(tp) = tcp_port {
                                    return Some(format!("{}:{}", from.ip(), tp));
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        None
    }
}

/// 启动本节点的发现应答线程
pub fn start_responder(cfg: &NodeCfg, tag: &str) {
    if !cfg.disc {
        return;
    }
    let port = cfg
        .bind
        .rsplit(':')
        .next()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(0);
    match disc::responder(cfg.node.clone(), port, cfg.disc_port_base, cfg.disc_span) {
        Ok(_) => log(
            tag,
            &format!(
                "disc listen port={} (node={})",
                disc::port_for(&cfg.node, cfg.disc_port_base, cfg.disc_span),
                cfg.node
            ),
        ),
        Err(e) => log(tag, &format!("disc bind failed: {} (忽略，回退配置值)", e)),
    }
}

/// peer = auto 时，用广播把对端地址解析出来；否则原样返回
pub fn resolve_peer(cfg: &mut NodeCfg, tag: &str, wait_ms: u64) -> bool {
    if cfg.peer != "auto" {
        return true;
    }
    if !cfg.disc {
        log(tag, "peer=auto 但 disc=0，无法发现");
        return false;
    }
    let t0 = Instant::now();
    loop {
        if let Some(p) = disc::discover(
            &cfg.ctx,
            &cfg.peer_node,
            cfg.disc_port_base,
            cfg.disc_span,
            cfg.disc_ms.min(wait_ms.max(1)),
        ) {
            log(tag, &format!("discovered peer_node={} at {}", cfg.peer_node, p));
            cfg.peer = p;
            return true;
        }
        if t0.elapsed().as_millis() as u64 >= wait_ms {
            return false;
        }
    }
}

// ============================================================
// 11. 配置（config.example + env 覆盖）
// ============================================================

#[derive(Clone, Debug)]
pub struct NodeCfg {
    pub mode: String,
    pub ctx: String,
    pub node: String,
    pub peer_node: String,
    pub bind: String,
    pub peer: String,
    pub arena_mb: usize,
    pub is_hub: bool,
    pub sub_ms: u64,
    pub poll_ms: u64,
    pub deadline_s: u64,
    pub hb_ms: u64,
    pub offline_s: u64,
    pub input_file: String,
    pub task_type: String,
    pub result_dump: String,
    pub linger_ms: u64,
    pub disc: bool,
    pub disc_port_base: u16,
    pub disc_span: u16,
    pub disc_ms: u64,
}

pub const HB_MARK: u8 = 0xB7;

fn parse_ini(text: &str, role: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut section = String::from("common");
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_lowercase();
            continue;
        }
        if section != "common" && section != role {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            out.insert(k.trim().to_lowercase(), v.trim().to_string());
        }
    }
    out
}

impl NodeCfg {
    pub fn load(path: &str, role: &str) -> io::Result<NodeCfg> {
        let mut m: HashMap<String, String> = HashMap::new();
        if Path::new(path).exists() {
            let text = fs::read_to_string(path)?;
            m.extend(parse_ini(&text, role));
        }
        // 环境变量覆盖：FABRIC_<KEY>
        for k in [
            "mode", "ctx", "node", "peer_node", "bind", "peer", "arena_mb", "is_hub", "sub_ms",
            "poll_ms", "deadline_s", "hb_ms", "offline_s", "input_file", "task_type", "result_dump",
            "linger_ms", "disc", "disc_port_base", "disc_span", "disc_ms",
        ] {
            if let Ok(v) = std::env::var(format!("FABRIC_{}", k.to_uppercase())) {
                m.insert(k.to_string(), v);
            }
        }

        let hub = role == "agent_a";
        let mode = m.get("mode").cloned().unwrap_or_else(|| "local".to_string());
        let (def_bind, def_peer) = default_addrs(&mode, hub);
        let get = |k: &str, d: &str| m.get(k).cloned().unwrap_or_else(|| d.to_string());
        let getn = |k: &str, d: u64| -> u64 { m.get(k).and_then(|v| v.parse::<u64>().ok()).unwrap_or(d) };

        Ok(NodeCfg {
            mode,
            ctx: get("ctx", "collab-session-001"),
            node: get("node", if hub { "A" } else { "B" }),
            peer_node: get("peer_node", if hub { "B" } else { "A" }),
            bind: get("bind", &def_bind),
            peer: get("peer", &def_peer),
            arena_mb: getn("arena_mb", 8) as usize,
            is_hub: m
                .get("is_hub")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(hub),
            sub_ms: getn("sub_ms", 10),
            poll_ms: getn("poll_ms", 100),
            deadline_s: getn("deadline_s", 30),
            hb_ms: getn("hb_ms", 1000),
            offline_s: getn("offline_s", 60),
            input_file: get("input_file", "input.txt"),
            task_type: get("task_type", "file_aggregate"),
            result_dump: get("result_dump", "result.txt"),
            linger_ms: getn("linger_ms", 1000),
            disc: m
                .get("disc")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(true),
            disc_port_base: getn("disc_port_base", 7800) as u16,
            disc_span: getn("disc_span", 100) as u16,
            disc_ms: getn("disc_ms", 1200),
        })
    }
}

/// A/B/C 三种网络模式只差这两个默认值：没有第三份代码。
fn default_addrs(mode: &str, hub: bool) -> (String, String) {
    let (pa, pb) = ("7788", "7799");
    match mode.to_lowercase().as_str() {
        // (A) 同机两进程：绑 loopback
        "local" => {
            if hub {
                (format!("127.0.0.1:{}", pa), format!("127.0.0.1:{}", pb))
            } else {
                (format!("127.0.0.1:{}", pb), format!("127.0.0.1:{}", pa))
            }
        }
        // (B) 局域网 / (C) Tailscale：绑全接口，peer 必须由配置给出真实地址
        _ => {
            if hub {
                (format!("0.0.0.0:{}", pa), format!("127.0.0.1:{}", pb))
            } else {
                (format!("0.0.0.0:{}", pb), format!("127.0.0.1:{}", pa))
            }
        }
    }
}
