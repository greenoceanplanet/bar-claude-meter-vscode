// Tray-only Claude usage meter. Fetches only when the icon is clicked.
#![windows_subsystem = "windows"]

use std::os::windows::process::CommandExt;
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use std::{mem, ptr};

use serde_json::Value;
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime};
use windows_sys::Win32::UI::Shell::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

const USAGE_URL: &str = "https://api.anthropic.com/api/oauth/usage";
const WM_TRAY: u32 = WM_APP + 1;
const ID_QUIT: usize = 1;
thread_local! { static CURRENT_ICON: std::cell::Cell<HICON> = const { std::cell::Cell::new(ptr::null_mut()) }; }
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Korean when the Windows display language is Korean; English otherwise.
fn ko() -> bool {
    use std::sync::OnceLock;
    static KO: OnceLock<bool> = OnceLock::new();
    *KO.get_or_init(|| unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() } & 0x3ff == 0x12)
}

fn tr(en: &'static str, ko_text: &'static str) -> &'static str {
    if ko() { ko_text } else { en }
}

#[allow(non_snake_case)]
fn EXPIRED() -> &'static str {
    tr("Token expired: run Claude Code once", "토큰 만료: Claude Code를 한 번 실행하세요")
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// "2026-12-06T10:00:00.123+09:00" / "...Z" -> unix ms
fn parse_iso(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |a: usize, n: usize| s.get(a..a + n)?.parse::<i64>().ok();
    let (y, mo, d, h, mi, se) = (num(0, 4)?, num(5, 2)?, num(8, 2)?, num(11, 2)?, num(14, 2)?, num(17, 2)?);
    // days from civil (Howard Hinnant)
    let y2 = if mo <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (if mo > 2 { mo - 3 } else { mo + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut secs = days * 86400 + h * 3600 + mi * 60 + se;
    // timezone offset after optional fraction
    let mut i = 19;
    if b.get(i) == Some(&b'.') {
        i += 1;
        while b.get(i).is_some_and(|c| c.is_ascii_digit()) {
            i += 1;
        }
    }
    if let Some(&sign) = b.get(i) {
        if sign == b'+' || sign == b'-' {
            let off = num(i + 1, 2)? * 3600 + num(i + 4, 2).unwrap_or(0) * 60;
            secs -= if sign == b'+' { off } else { -off };
        }
    }
    Some(secs * 1000)
}

/// Local wall-clock for a unix ms time: "14:30", or "12/9 14:30" when not today.
fn local_clock(ms: i64, now: i64) -> String {
    unsafe fn local(ms: i64) -> SYSTEMTIME {
        let t = (ms as u64) * 10_000 + 116_444_736_000_000_000;
        let ft = FILETIME { dwLowDateTime: t as u32, dwHighDateTime: (t >> 32) as u32 };
        let (mut utc, mut loc): (SYSTEMTIME, SYSTEMTIME) = (mem::zeroed(), mem::zeroed());
        FileTimeToSystemTime(&ft, &mut utc);
        SystemTimeToTzSpecificLocalTime(ptr::null(), &utc, &mut loc);
        loc
    }
    unsafe {
        let (t, n) = (local(ms), local(now));
        if (t.wYear, t.wMonth, t.wDay) == (n.wYear, n.wMonth, n.wDay) {
            format!("{:02}:{:02}", t.wHour, t.wMinute)
        } else {
            let i = (t.wDayOfWeek % 7) as usize;
            let dow = if ko() {
                ["일", "월", "화", "수", "목", "금", "토"][i]
            } else {
                ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][i]
            };
            format!("{}/{} {dow} {:02}:{:02}", t.wMonth, t.wDay, t.wHour, t.wMinute)
        }
    }
}

fn format_left(ms: i64) -> String {
    let m = (ms.max(0) + 59_999) / 60_000;
    let (d, h, m) = (m / 1440, m % 1440 / 60, m % 60);
    if d > 0 {
        if ko() { format!("{d}일 {h}시간") } else { format!("{d}d {h}h") }
    } else if h > 0 {
        if ko() { format!("{h}시간 {m}분") } else { format!("{h}h {m}m") }
    } else {
        if ko() { format!("{m}분") } else { format!("{m}m") }
    }
}

const BAR_W: i32 = 140; // inner width
const HALF: i32 = 9;
const BORDER: u32 = 0xFF70_7070;
// BGRA, premultiplied alpha
const ORANGE: u32 = 0xFFD9_7757; // Claude orange #D97757
const GRAY: u32 = 0xFF8C_8C8C;
const EMPTY_TOP: u32 = 0x3C3C_3C3C; // faint
const EMPTY_BOTTOM: u32 = 0x2020_2020;

/// Per-channel mix of two premultiplied BGRA colors; c = coverage of `full` (0..1).
fn mix(empty: u32, full: u32, c: f64) -> u32 {
    (0..4).fold(0, |acc, k| {
        let sh = k * 8;
        let (e, f) = ((empty >> sh) & 0xff, (full >> sh) & 0xff);
        acc | (((e as f64) + (f as f64 - e as f64) * c).round() as u32) << sh
    })
}

/// Continuous two-tone bar: top half = quota left (orange), bottom half = time left (gray).
/// The edge pixel is blended by its coverage, so small differences still show.
unsafe fn bar_bitmap(quota_left: f64, time_left: Option<f64>) -> HBITMAP {
    // 1px box border around [top half | 1px gap | bottom half]
    let (w, h) = (BAR_W + 2, 2 * HALF + 3);
    let mut bi: BITMAPINFO = mem::zeroed();
    bi.bmiHeader.biSize = mem::size_of::<BITMAPINFOHEADER>() as u32;
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h; // top-down
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    let mut bits: *mut core::ffi::c_void = ptr::null_mut();
    let hbm = CreateDIBSection(ptr::null_mut(), &bi, DIB_RGB_COLORS, &mut bits, ptr::null_mut(), 0);
    if hbm.is_null() {
        return hbm;
    }
    let px = std::slice::from_raw_parts_mut(bits as *mut u32, (w * h) as usize);
    let qx = quota_left.clamp(0.0, 1.0) * BAR_W as f64;
    let tx = time_left.unwrap_or(0.0).clamp(0.0, 1.0) * BAR_W as f64;
    for y in 0..h {
        for x in 0..w {
            let (ix, iy) = (x - 1, y - 1);
            let cov = |edge: f64| (edge - ix as f64).clamp(0.0, 1.0);
            px[(y * w + x) as usize] = if x == 0 || y == 0 || x == w - 1 || y == h - 1 {
                BORDER
            } else if iy < HALF {
                mix(EMPTY_TOP, ORANGE, cov(qx))
            } else if iy == HALF {
                0
            } else {
                mix(EMPTY_BOTTOM, GRAY, cov(tx))
            };
        }
    }
    hbm
}

/// Tray icon: orange bar (quota left) on top, gray bar (time left) below; empty part faint.
unsafe fn make_icon(quota_left: f64, time_left: f64) -> HICON {
    let n = GetSystemMetrics(SM_CXSMICON).max(16);
    let mut bi: BITMAPINFO = mem::zeroed();
    bi.bmiHeader.biSize = mem::size_of::<BITMAPINFOHEADER>() as u32;
    bi.bmiHeader.biWidth = n;
    bi.bmiHeader.biHeight = -n;
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    let mut bits: *mut core::ffi::c_void = ptr::null_mut();
    let color = CreateDIBSection(ptr::null_mut(), &bi, DIB_RGB_COLORS, &mut bits, ptr::null_mut(), 0);
    let px = std::slice::from_raw_parts_mut(bits as *mut u32, (n * n) as usize);
    // Two bars, each ~40% of height, small gap, centered vertically.
    let bh = n * 2 / 5;
    let gap = (n / 16).max(1);
    let y0 = (n - 2 * bh - gap) / 2;
    let edge = |f: f64| f.clamp(0.0, 1.0) * n as f64;
    let (qx, tx) = (edge(quota_left), edge(time_left));
    const EMPTY: u32 = 0x5050_5050;
    for y in 0..n {
        for x in 0..n {
            let cov = |e: f64| (e - x as f64).clamp(0.0, 1.0);
            px[(y * n + x) as usize] = if y >= y0 && y < y0 + bh {
                mix(EMPTY, ORANGE, cov(qx))
            } else if y >= y0 + bh + gap && y < y0 + 2 * bh + gap {
                mix(EMPTY, GRAY, cov(tx))
            } else {
                0
            };
        }
    }
    let mask = CreateBitmap(n, n, 1, 1, ptr::null());
    let ii = ICONINFO { fIcon: 1, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
    let icon = CreateIconIndirect(&ii);
    DeleteObject(color);
    DeleteObject(mask);
    icon
}

unsafe fn set_icon(hwnd: HWND, icon: HICON) {
    let mut nid: NOTIFYICONDATAW = mem::zeroed();
    nid.cbSize = mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_ICON;
    nid.hIcon = icon;
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

struct Line {
    text: String,
    bar: Option<(f64, Option<f64>)>,
}

fn fetch() -> Result<Value, String> {
    let dir = std::env::var("CLAUDE_CONFIG_DIR")
        .unwrap_or_else(|_| format!("{}\\.claude", std::env::var("USERPROFILE").unwrap_or_default()));
    let text = std::fs::read_to_string(format!("{dir}\\.credentials.json"))
        .map_err(|_| tr("Not logged in to Claude Code", "Claude Code 로그인 정보가 없습니다").to_string())?;
    let creds: Value = serde_json::from_str(&text).map_err(|_| tr("Cannot read the login file", "로그인 정보 파일을 읽을 수 없습니다"))?;
    let oauth = &creds["claudeAiOauth"];
    let token = oauth["accessToken"].as_str().ok_or(tr("Not logged in to Claude Code", "Claude Code 로그인 정보가 없습니다"))?;
    if oauth["expiresAt"].as_i64().is_some_and(|e| now_ms() >= e) {
        return Err(EXPIRED().into());
    }
    let out = Command::new("curl.exe")
        .args(["-s", "-m", "15", "-w", "\n%{http_code}", USAGE_URL])
        .args(["-H", &format!("Authorization: Bearer {token}")])
        .args(["-H", "anthropic-beta: oauth-2025-04-20", "-H", "Content-Type: application/json"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("{}: {e}", tr("curl failed", "curl 실행 실패")))?;
    let s = String::from_utf8_lossy(&out.stdout);
    let (body, code) = s.rsplit_once('\n').ok_or(tr("Network error", "네트워크 오류"))?;
    match code.trim() {
        "200" => serde_json::from_str(body).map_err(|_| tr("Unexpected response", "응답 형식 오류").into()),
        "401" => Err(EXPIRED().into()),
        "429" => Err(tr("Too many requests. Try again later", "요청이 너무 잦습니다. 잠시 후 다시 시도하세요").into()),
        "000" => Err(tr("Network error", "네트워크 오류").into()),
        c => Err(format!("HTTP {c}")),
    }
}

/// (menu lines, tooltip)
fn report() -> (Vec<Line>, String, Option<(f64, f64)>) {
    match fetch() {
        Err(e) => (vec![Line { text: e.clone(), bar: None }], format!("Claude: {e}"), None),
        Ok(body) => {
            let now = now_ms();
            let mut lines = vec![];
            let mut tip = vec![];
            let mut icon = None;
            for (kind, label, window_ms) in [("five_hour", "5h", 5 * 3_600_000i64), ("seven_day", "7d", 7 * 86_400_000)] {
                let Some(used) = body[kind]["utilization"].as_f64() else { continue };
                let left_pct = (100.0 - used).max(0.0);
                let reset = body[kind]["resets_at"].as_str().and_then(parse_iso);
                let ms = reset.map(|t| (t - now).max(0));
                let time = reset
                    .map(|t| if ko() { format!("  {} 후 초기화 ({})", format_left(t - now), local_clock(t, now)) } else { format!("  resets in {} ({})", format_left(t - now), local_clock(t, now)) })
                    .unwrap_or_default();
                lines.push(Line {
                    text: format!("{label}   {left_pct:.0}% {}{time}", tr("left", "남음")),
                    bar: Some((left_pct / 100.0, ms.map(|m| m as f64 / window_ms as f64))),
                });
                if icon.is_none() {
                    icon = Some((left_pct / 100.0, ms.map(|m| m as f64 / window_ms as f64).unwrap_or(0.0)));
                }
                tip.push(format!("{label} {left_pct:.0}%"));
            }
            if lines.is_empty() {
                lines.push(Line { text: tr("No usage data", "사용량 정보가 없습니다").into(), bar: None });
            }
            (lines, format!("Claude {}: {}", tr("left", "잔량"), tip.join(" · ")), icon)
        }
    }
}

unsafe fn set_tip(hwnd: HWND, tip: &str) {
    let mut nid: NOTIFYICONDATAW = mem::zeroed();
    nid.cbSize = mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid.uFlags = NIF_TIP;
    for (d, s) in nid.szTip.iter_mut().zip(tip.encode_utf16().take(127)) {
        *d = s;
    }
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

unsafe fn show_menu(hwnd: HWND) {
    let (lines, tip, icon) = report();
    set_tip(hwnd, &tip);
    if let Some((q, t)) = icon {
        let h = make_icon(q, t);
        set_icon(hwnd, h);
        let old = CURRENT_ICON.replace(h);
        if !old.is_null() {
            DestroyIcon(old);
        }
    }
    let menu = CreatePopupMenu();
    let mut bitmaps = vec![];
    for (i, l) in lines.iter().enumerate() {
        let id = 100 + i;
        AppendMenuW(menu, MF_STRING, id, wide(&l.text).as_ptr());
        if let Some((q, t)) = l.bar {
            let hbm = bar_bitmap(q, t);
            let mut mii: MENUITEMINFOW = mem::zeroed();
            mii.cbSize = mem::size_of::<MENUITEMINFOW>() as u32;
            mii.fMask = MIIM_BITMAP;
            mii.hbmpItem = hbm;
            SetMenuItemInfoW(menu, id as u32, 0, &mii);
            bitmaps.push(hbm);
        }
    }
    AppendMenuW(menu, MF_SEPARATOR, 0, ptr::null());
    AppendMenuW(menu, MF_STRING, ID_QUIT, wide(tr("Quit", "종료")).as_ptr());
    let mut pt = POINT { x: 0, y: 0 };
    GetCursorPos(&mut pt);
    SetForegroundWindow(hwnd);
    let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, ptr::null());
    DestroyMenu(menu);
    for b in bitmaps {
        DeleteObject(b);
    }
    if cmd as usize == ID_QUIT {
        DestroyWindow(hwnd);
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TRAY => {
            let ev = (lp & 0xffff) as u32;
            if ev == WM_LBUTTONUP || ev == WM_RBUTTONUP {
                show_menu(hwnd);
            }
            0
        }
        WM_DESTROY => {
            let mut nid: NOTIFYICONDATAW = mem::zeroed();
            nid.cbSize = mem::size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = hwnd;
            nid.uID = 1;
            Shell_NotifyIconW(NIM_DELETE, &nid);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

fn main() {
    unsafe {
        // Single instance: a second launch finds the mutex and exits. Held until process exit.
        let _mutex = CreateMutexW(ptr::null(), 0, wide(r"Local\ClaudeMeterTray.SingleInstance").as_ptr());
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return;
        }
        let hinst = GetModuleHandleW(ptr::null());
        let class = wide("ClaudeMeterTray");
        let mut wc: WNDCLASSW = mem::zeroed();
        wc.lpfnWndProc = Some(wndproc);
        wc.hInstance = hinst;
        wc.lpszClassName = class.as_ptr();
        RegisterClassW(&wc);
        let hwnd = CreateWindowExW(0, class.as_ptr(), class.as_ptr(), 0, 0, 0, 0, 0, ptr::null_mut(), ptr::null_mut(), hinst, ptr::null());

        let mut nid: NOTIFYICONDATAW = mem::zeroed();
        nid.cbSize = mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd;
        nid.uID = 1;
        nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
        nid.uCallbackMessage = WM_TRAY;
        nid.hIcon = make_icon(1.0, 1.0);
        CURRENT_ICON.set(nid.hIcon);
        for (d, s) in nid.szTip.iter_mut().zip(tr("Claude usage (click to check)", "Claude 사용량 (클릭해서 조회)").encode_utf16()) {
            *d = s;
        }
        Shell_NotifyIconW(NIM_ADD, &nid);

        let mut msg: MSG = mem::zeroed();
        while GetMessageW(&mut msg, ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}
