// Computer-use primitives for the desktop. Screen capture and input injection
// live here, in the signed .app, because macOS grants Screen Recording and
// Accessibility to the bundle identity, never to the sidecar CLI.
#[cfg(target_os = "macos")]
use base64::Engine;
use serde::{Deserialize, Serialize};

#[cfg(target_os = "macos")]
use core_foundation::{
    base::{CFType, TCFType},
    dictionary::{CFDictionary, CFDictionaryRef},
    number::CFNumber,
    string::CFString,
};
#[cfg(target_os = "macos")]
use core_graphics::{
    display::CGDisplay,
    event::{
        CGEvent, CGEventFlags, CGEventTapLocation, CGEventType, CGKeyCode, CGMouseButton,
        ScrollEventUnit,
    },
    event_source::{CGEventSource, CGEventSourceStateID},
    geometry::CGPoint,
    window::{
        kCGWindowBounds, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
        kCGWindowListOptionOnScreenOnly, kCGWindowOwnerPID,
    },
};

/// Apps the agent may never drive: they hold credentials or the privacy
/// settings that gate this very feature.
const BLOCKED_BUNDLES: &[&str] = &[
    "com.apple.systempreferences",
    "com.apple.keychainaccess",
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.apple.Passwords",
    "io.alacritty",
    "net.kovidgoyal.kitty",
    "dev.warp.Warp-Stable",
    "com.mitchellh.ghostty",
    "com.github.wez.wezterm",
];

/// Terminals without a bundle id still show up by name; a shell is a
/// credential surface whatever it is called.
const BLOCKED_NAMES: &[&str] = &["alacritty", "Alacritty", "Terminal", "iTerm2", "kitty", "Warp", "Ghostty", "WezTerm"];

#[derive(Serialize)]
pub struct CuaPermissions {
    pub screen_recording: bool,
    pub accessibility: bool,
}

#[derive(Serialize)]
pub struct CuaScreenshot {
    pub png_base64: String,
    pub width: u32,
    pub height: u32,
    pub display_width: u32,
    pub display_height: u32,
    pub scale: f64,
}

#[derive(Serialize, Clone)]
pub struct CuaWindow {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize, Clone)]
pub struct CuaFrontmost {
    pub bundle_id: String,
    pub name: String,
    pub pid: i32,
    pub blocked: bool,
    pub window: Option<CuaWindow>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum CuaAction {
    Click { x: f64, y: f64 },
    DoubleClick { x: f64, y: f64 },
    RightClick { x: f64, y: f64 },
    Move { x: f64, y: f64 },
    Drag { from_x: f64, from_y: f64, to_x: f64, to_y: f64 },
    Type { text: String },
    Key { keys: String },
    Scroll { x: f64, y: f64, dx: i32, dy: i32 },
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXIsProcessTrustedWithOptions(options: *const std::ffi::c_void) -> bool;
    static kAXTrustedCheckOptionPrompt: core_foundation::string::CFStringRef;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGEventSourceKeyState(state: u32, key: CGKeyCode) -> bool;
}

#[cfg(target_os = "macos")]
const ESCAPE_KEY: CGKeyCode = 53;

/// Holding Escape is the user's kill switch: any action that starts while it
/// is down is refused, and the tool stops the run on that error.
#[cfg(target_os = "macos")]
fn user_interrupt() -> bool {
    unsafe { CGEventSourceKeyState(CGEventSourceStateID::HIDSystemState as u32, ESCAPE_KEY) }
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn cua_permissions(request: bool) -> CuaPermissions {
    let screen_recording = unsafe {
        if request && !CGPreflightScreenCaptureAccess() {
            CGRequestScreenCaptureAccess()
        } else {
            CGPreflightScreenCaptureAccess()
        }
    };
    let accessibility = unsafe {
        if request && !AXIsProcessTrusted() {
            use core_foundation::boolean::CFBoolean;
            let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
            let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::true_value().as_CFType())]);
            AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef() as *const std::ffi::c_void)
        } else {
            AXIsProcessTrusted()
        }
    };
    CuaPermissions { screen_recording, accessibility }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn cua_permissions(_request: bool) -> CuaPermissions {
    CuaPermissions { screen_recording: false, accessibility: false }
}

#[cfg(target_os = "macos")]
fn pack_bgra_to_rgba_scaled(
    bytes: &[u8],
    src_w: u32,
    src_h: u32,
    row_bytes: usize,
    max_edge: Option<u32>,
) -> Result<(u32, u32, Vec<u8>), String> {
    if src_w == 0 || src_h == 0 {
        return Err("SCREEN_CAPTURE_FAILED".into());
    }
    let required_bytes = (src_h as usize - 1)
        .checked_mul(row_bytes)
        .and_then(|n| n.checked_add(src_w as usize * 4))
        .ok_or("SCREEN_CAPTURE_FAILED")?;
    if bytes.len() < required_bytes {
        return Err("SCREEN_CAPTURE_FAILED".into());
    }

    // Bound caller-controlled dimensions before allocating RGBA and PNG buffers.
    // A malicious or accidental u32::MAX request must not exhaust app memory.
    let max_edge = max_edge.unwrap_or(1440).clamp(64, 2048);
    let longest = src_w.max(src_h);
    let scale = if longest > max_edge {
        max_edge as f64 / longest as f64
    } else {
        1.0
    };
    let out_w = ((src_w as f64 * scale).round() as u32).max(1);
    let out_h = ((src_h as f64 * scale).round() as u32).max(1);

    let sx_offsets: Vec<usize> = (0..out_w)
        .map(|x| (((x as f64 / scale) as usize).min(src_w as usize - 1)) * 4)
        .collect();
    let mut rgba = vec![255u8; (out_w * out_h * 4) as usize];
    for y in 0..out_h {
        let sy = ((y as f64 / scale) as usize).min(src_h as usize - 1);
        let src_row = &bytes[sy * row_bytes..];
        let dst_row = &mut rgba[(y * out_w * 4) as usize..((y + 1) * out_w * 4) as usize];
        for (x, &sx4) in sx_offsets.iter().enumerate() {
            let d = x * 4;
            dst_row[d] = src_row[sx4 + 2];
            dst_row[d + 1] = src_row[sx4 + 1];
            dst_row[d + 2] = src_row[sx4];
        }
    }
    Ok((out_w, out_h, rgba))
}

#[cfg(target_os = "macos")]
fn encode_rgba_png(out_w: u32, out_h: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, out_w, out_h);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    }
    Ok(png)
}

/// Capture the main display and return it as PNG, scaled so the longer edge
/// is at most `max_edge` logical points (default 1440) to keep model input small.
#[cfg(target_os = "macos")]
fn cua_screenshot_sync(max_edge: Option<u32>) -> Result<CuaScreenshot, String> {
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err("SCREEN_RECORDING_DENIED".into());
    }
    let display = CGDisplay::main();
    let image = display.image().ok_or("SCREEN_CAPTURE_FAILED")?;
    let src_w = image.width() as u32;
    let src_h = image.height() as u32;
    let row = image.bytes_per_row();
    if image.bits_per_pixel() != 32 {
        return Err(format!("UNSUPPORTED_PIXEL_FORMAT:{}", image.bits_per_pixel()));
    }
    let data = image.data();
    let (out_w, out_h, rgba) = pack_bgra_to_rgba_scaled(data.bytes(), src_w, src_h, row, max_edge)?;
    let png = encode_rgba_png(out_w, out_h, &rgba)?;
    let bounds = display.bounds();
    Ok(CuaScreenshot {
        png_base64: base64::engine::general_purpose::STANDARD.encode(png),
        width: out_w,
        height: out_h,
        display_width: bounds.size.width as u32,
        display_height: bounds.size.height as u32,
        scale: out_w as f64 / bounds.size.width,
    })
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn cua_screenshot(max_edge: Option<u32>) -> Result<CuaScreenshot, String> {
    tauri::async_runtime::spawn_blocking(move || cua_screenshot_sync(max_edge))
        .await
        .map_err(|e| format!("CUA screenshot task failed: {e}"))?
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn cua_screenshot(_max_edge: Option<u32>) -> Result<CuaScreenshot, String> {
    Err("CUA_UNSUPPORTED_PLATFORM".into())
}

#[cfg(target_os = "macos")]
fn frontmost() -> Result<CuaFrontmost, String> {
    use objc2_app_kit::NSWorkspace;
    let workspace = NSWorkspace::sharedWorkspace();
    let app = workspace.frontmostApplication().ok_or("NO_FRONTMOST_APP")?;
    let bundle_id = app.bundleIdentifier().map(|s| s.to_string()).unwrap_or_default();
    let name = app.localizedName().map(|s| s.to_string()).unwrap_or_default();
    let pid = app.processIdentifier();
    let window = largest_window_of(pid);
    Ok(CuaFrontmost {
        blocked: BLOCKED_BUNDLES.contains(&bundle_id.as_str()) || BLOCKED_NAMES.contains(&name.as_str()),
        bundle_id,
        name,
        pid,
        window,
    })
}

#[cfg(target_os = "macos")]
fn largest_window_of(pid: i32) -> Option<CuaWindow> {
    let list = CGDisplay::window_list_info(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        None,
    )?;
    let mut best: Option<CuaWindow> = None;
    for item in list.iter() {
        let dict: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(*item as CFDictionaryRef) };
        let key = |k: core_foundation::string::CFStringRef| unsafe { CFString::wrap_under_get_rule(k) };
        let owner = dict
            .find(&key(unsafe { kCGWindowOwnerPID }))
            .and_then(|v| v.downcast::<CFNumber>())
            .and_then(|n| n.to_i64());
        if owner != Some(pid as i64) {
            continue;
        }
        let layer = dict
            .find(&key(unsafe { kCGWindowLayer }))
            .and_then(|v| v.downcast::<CFNumber>())
            .and_then(|n| n.to_i64());
        if layer != Some(0) {
            continue;
        }
        let Some(bounds) = dict
            .find(&key(unsafe { kCGWindowBounds }))
            .and_then(|v| v.downcast::<CFDictionary>())
        else {
            continue;
        };
        let num = |name: &str| {
            bounds
                .find(CFString::new(name).as_CFTypeRef())
                .map(|v| unsafe { CFNumber::wrap_under_get_rule(*v as core_foundation::number::CFNumberRef) })
                .and_then(|n| n.to_f64())
        };
        let (Some(x), Some(y), Some(width), Some(height)) = (num("X"), num("Y"), num("Width"), num("Height")) else {
            continue;
        };
        let candidate = CuaWindow { x, y, width, height };
        let area = candidate.width * candidate.height;
        if best.as_ref().map_or(true, |b| area > b.width * b.height) {
            best = Some(candidate);
        }
    }
    best
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn cua_frontmost() -> Result<CuaFrontmost, String> {
    frontmost()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn cua_frontmost() -> Result<CuaFrontmost, String> {
    Err("CUA_UNSUPPORTED_PLATFORM".into())
}

const NAKATA_BUNDLE: &str = "com.nakata.desktop";

#[cfg(target_os = "macos")]
fn activate(bundle_id: &str) {
    use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication};
    use objc2_foundation::NSString;
    let apps = NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(bundle_id));
    if let Some(app) = apps.iter().next() {
        app.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
    }
}

#[cfg(target_os = "macos")]
fn inside(window: &CuaWindow, x: f64, y: f64) -> bool {
    x.is_finite()
        && y.is_finite()
        && x >= window.x
        && y >= window.y
        && x <= window.x + window.width
        && y <= window.y + window.height
}

#[cfg(target_os = "macos")]
fn clamp_scroll_deltas(dx: i32, dy: i32) -> (i32, i32) {
    (dx.clamp(-50, 50), dy.clamp(-50, 50))
}

#[cfg(target_os = "macos")]
fn run_on_main<T: Send + 'static>(
    app: &tauri::AppHandle,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("MAIN_THREAD_DISPATCH_FAILED:{e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|_| "MAIN_THREAD_TIMEOUT".to_string())
}

#[cfg(target_os = "macos")]
fn source() -> Result<CGEventSource, String> {
    CGEventSource::new(CGEventSourceStateID::HIDSystemState).map_err(|_| "EVENT_SOURCE_FAILED".to_string())
}

#[cfg(target_os = "macos")]
fn post_mouse(kind: CGEventType, x: f64, y: f64, button: CGMouseButton, clicks: i64) -> Result<(), String> {
    let event = CGEvent::new_mouse_event(source()?, kind, CGPoint::new(x, y), button)
        .map_err(|_| "MOUSE_EVENT_FAILED".to_string())?;
    if clicks > 1 {
        event.set_integer_value_field(core_graphics::event::EventField::MOUSE_EVENT_CLICK_STATE, clicks);
    }
    event.post(CGEventTapLocation::HID);
    Ok(())
}

#[cfg(target_os = "macos")]
fn click(x: f64, y: f64, button: CGMouseButton, clicks: i64) -> Result<(), String> {
    let (down, up) = match button {
        CGMouseButton::Left => (CGEventType::LeftMouseDown, CGEventType::LeftMouseUp),
        CGMouseButton::Right => (CGEventType::RightMouseDown, CGEventType::RightMouseUp),
        CGMouseButton::Center => (CGEventType::OtherMouseDown, CGEventType::OtherMouseUp),
    };
    post_mouse(CGEventType::MouseMoved, x, y, button, 1)?;
    for n in 1..=clicks {
        post_mouse(down, x, y, button, n)?;
        post_mouse(up, x, y, button, n)?;
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn key_code(name: &str) -> Option<CGKeyCode> {
    let code = match name {
        "a" => 0, "s" => 1, "d" => 2, "f" => 3, "h" => 4, "g" => 5, "z" => 6, "x" => 7, "c" => 8, "v" => 9,
        "b" => 11, "q" => 12, "w" => 13, "e" => 14, "r" => 15, "y" => 16, "t" => 17, "1" => 18, "2" => 19,
        "3" => 20, "4" => 21, "6" => 22, "5" => 23, "=" => 24, "9" => 25, "7" => 26, "-" => 27, "8" => 28,
        "0" => 29, "]" => 30, "o" => 31, "u" => 32, "[" => 33, "i" => 34, "p" => 35, "l" => 37, "j" => 38,
        "'" => 39, "k" => 40, ";" => 41, "\\" => 42, "," => 43, "/" => 44, "n" => 45, "m" => 46, "." => 47,
        "`" => 50,
        "return" | "enter" => 36, "tab" => 48, "space" => 49, "delete" | "backspace" => 51, "escape" | "esc" => 53,
        "forwarddelete" => 117, "home" => 115, "end" => 119, "pageup" => 116, "pagedown" => 121,
        "left" => 123, "right" => 124, "down" => 125, "up" => 126,
        "f1" => 122, "f2" => 120, "f3" => 99, "f4" => 118, "f5" => 96, "f6" => 97, "f7" => 98, "f8" => 100,
        "f9" => 101, "f10" => 109, "f11" => 103, "f12" => 111,
        _ => return None,
    };
    Some(code)
}

#[cfg(target_os = "macos")]
fn press_combo(keys: &str) -> Result<(), String> {
    let mut flags = CGEventFlags::CGEventFlagNull;
    let mut key: Option<CGKeyCode> = None;
    for part in keys.split('+').map(|p| p.trim().to_ascii_lowercase()) {
        match part.as_str() {
            "cmd" | "command" | "meta" => flags |= CGEventFlags::CGEventFlagCommand,
            "shift" => flags |= CGEventFlags::CGEventFlagShift,
            "ctrl" | "control" => flags |= CGEventFlags::CGEventFlagControl,
            "alt" | "option" | "opt" => flags |= CGEventFlags::CGEventFlagAlternate,
            other => {
                if key.is_some() {
                    return Err(format!("KEY_COMBO_INVALID:{keys}"));
                }
                key = Some(key_code(other).ok_or_else(|| format!("KEY_UNKNOWN:{other}"))?);
            }
        }
    }
    let code = key.ok_or_else(|| format!("KEY_COMBO_INVALID:{keys}"))?;
    for down in [true, false] {
        let event = CGEvent::new_keyboard_event(source()?, code, down).map_err(|_| "KEY_EVENT_FAILED".to_string())?;
        event.set_flags(flags);
        event.post(CGEventTapLocation::HID);
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn type_text(text: &str) -> Result<(), String> {
    for chunk in text.chars().collect::<Vec<_>>().chunks(20) {
        let piece: String = chunk.iter().collect();
        for down in [true, false] {
            let event = CGEvent::new_keyboard_event(source()?, 0, down).map_err(|_| "KEY_EVENT_FAILED".to_string())?;
            event.set_string(&piece);
            event.post(CGEventTapLocation::HID);
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    Ok(())
}

/// Inject one input action into the frontmost app. The caller names the app
/// it was approved for; any mismatch, a blocked app or a point outside that
/// app's window is refused before anything is posted.
/// AppKit calls (`NSWorkspace` / `NSRunningApplication`) are dispatched to the
/// macOS main thread while sleeps and CoreGraphics event posting stay off it.
#[cfg(target_os = "macos")]
fn cua_input_sync(
    app: &tauri::AppHandle,
    expected_bundle: String,
    action: CuaAction,
) -> Result<CuaFrontmost, String> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err("ACCESSIBILITY_DENIED".into());
    }
    if user_interrupt() {
        return Err("USER_INTERRUPT".into());
    }
    let mut front = run_on_main(app, frontmost)??;
    // Answering the approval card leaves Nakata itself in front; hand focus
    // back to the approved app before posting anything.
    if front.bundle_id == NAKATA_BUNDLE && expected_bundle != NAKATA_BUNDLE {
        let target_bundle = expected_bundle.clone();
        run_on_main(app, move || activate(&target_bundle))?;
        std::thread::sleep(std::time::Duration::from_millis(400));
        front = run_on_main(app, frontmost)??;
    }
    if front.blocked {
        return Err(format!("BLOCKED_APP:{}", front.bundle_id));
    }
    if front.bundle_id != expected_bundle {
        return Err(format!("APP_CHANGED:{}", front.bundle_id));
    }
    let window = front.window.clone().ok_or("NO_WINDOW")?;
    let check = |x: f64, y: f64| -> Result<(), String> {
        if inside(&window, x, y) { Ok(()) } else { Err(format!("OUT_OF_WINDOW:{x},{y}")) }
    };
    match action {
        CuaAction::Click { x, y } => { check(x, y)?; click(x, y, CGMouseButton::Left, 1)?; }
        CuaAction::DoubleClick { x, y } => { check(x, y)?; click(x, y, CGMouseButton::Left, 2)?; }
        CuaAction::RightClick { x, y } => { check(x, y)?; click(x, y, CGMouseButton::Right, 1)?; }
        CuaAction::Move { x, y } => { check(x, y)?; post_mouse(CGEventType::MouseMoved, x, y, CGMouseButton::Left, 1)?; }
        CuaAction::Drag { from_x, from_y, to_x, to_y } => {
            check(from_x, from_y)?;
            check(to_x, to_y)?;
            post_mouse(CGEventType::MouseMoved, from_x, from_y, CGMouseButton::Left, 1)?;
            post_mouse(CGEventType::LeftMouseDown, from_x, from_y, CGMouseButton::Left, 1)?;
            let steps = 12;
            for i in 1..=steps {
                let t = i as f64 / steps as f64;
                let x = from_x + (to_x - from_x) * t;
                let y = from_y + (to_y - from_y) * t;
                post_mouse(CGEventType::LeftMouseDragged, x, y, CGMouseButton::Left, 1)?;
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            post_mouse(CGEventType::LeftMouseUp, to_x, to_y, CGMouseButton::Left, 1)?;
        }
        CuaAction::Type { text } => {
            if text.chars().count() > 4000 {
                return Err("TEXT_TOO_LONG".into());
            }
            type_text(&text)?;
        }
        CuaAction::Key { keys } => press_combo(&keys)?,
        CuaAction::Scroll { x, y, dx, dy } => {
            check(x, y)?;
            post_mouse(CGEventType::MouseMoved, x, y, CGMouseButton::Left, 1)?;
            let (cdx, cdy) = clamp_scroll_deltas(dx, dy);
            let event = CGEvent::new_scroll_event(source()?, ScrollEventUnit::LINE, 2, cdy, cdx, 0)
                .map_err(|_| "SCROLL_EVENT_FAILED".to_string())?;
            event.post(CGEventTapLocation::HID);
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(120));
    run_on_main(app, frontmost)?
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn cua_input(
    app: tauri::AppHandle,
    expected_bundle: String,
    action: CuaAction,
) -> Result<CuaFrontmost, String> {
    tauri::async_runtime::spawn_blocking(move || cua_input_sync(&app, expected_bundle, action))
        .await
        .map_err(|e| format!("CUA input task failed: {e}"))?
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn bgra_scaling_packs_rgba_and_clamps_max_edge() {
        // 4x2 BGRA image with row padding (stride = 20 bytes instead of 16).
        let stride = 20usize;
        let mut bgra = vec![0u8; stride * 2];
        // Pixel (0, 0): B=10, G=20, R=30, A=0 -> RGBA (30, 20, 10, 255)
        bgra[0..4].copy_from_slice(&[10, 20, 30, 0]);
        // Pixel (3, 1): B=100, G=150, R=200, A=0 -> RGBA (200, 150, 100, 255)
        bgra[stride + 12..stride + 16].copy_from_slice(&[100, 150, 200, 0]);

        let (w, h, rgba) = pack_bgra_to_rgba_scaled(&bgra, 4, 2, stride, Some(u32::MAX)).unwrap();
        assert_eq!((w, h), (4, 2));
        assert_eq!(&rgba[0..4], &[30, 20, 10, 255]);
        assert_eq!(&rgba[28..32], &[200, 150, 100, 255]);

        let png = encode_rgba_png(w, h, &rgba).unwrap();
        let decoder = png::Decoder::new(std::io::Cursor::new(&png));
        let mut reader = decoder.read_info().unwrap();
        let mut decoded = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut decoded).unwrap();
        assert_eq!((info.width, info.height), (4, 2));
        assert_eq!(&decoded[0..4], &[30, 20, 10, 255]);
        assert_eq!(&decoded[28..32], &[200, 150, 100, 255]);

        // Downscaling: 4000x2000 clamped at max_edge=2048 (even if u32::MAX passed? no, max_edge=200 -> 200x100)
        let big_stride = 4000 * 4;
        let big_bgra = vec![42u8; big_stride * 2000];
        let (sw, sh, srgba) = pack_bgra_to_rgba_scaled(&big_bgra, 4000, 2000, big_stride, Some(200)).unwrap();
        assert_eq!((sw, sh), (200, 100));
        assert_eq!(srgba.len(), 200 * 100 * 4);
    }

    #[test]
    fn bgra_packing_rejects_zero_or_truncated_buffers() {
        assert!(pack_bgra_to_rgba_scaled(&[0; 16], 0, 2, 8, None).is_err());
        assert!(pack_bgra_to_rgba_scaled(&[0; 8], 4, 2, 16, None).is_err());
    }

    #[test]
    fn coordinate_bounds_and_scroll_clamping_enforce_invariants() {
        let win = CuaWindow { x: 100.0, y: 200.0, width: 300.0, height: 400.0 };
        assert!(inside(&win, 100.0, 200.0));
        assert!(inside(&win, 400.0, 600.0));
        assert!(!inside(&win, 99.9, 250.0));
        assert!(!inside(&win, 400.1, 250.0));
        assert!(!inside(&win, f64::NAN, 250.0));
        assert!(!inside(&win, 150.0, f64::INFINITY));
        assert_eq!(clamp_scroll_deltas(-500, 500), (-50, 50));
        assert_eq!(clamp_scroll_deltas(12, -7), (12, -7));
    }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn cua_input(_expected_bundle: String, _action: CuaAction) -> Result<CuaFrontmost, String> {
    Err("CUA_UNSUPPORTED_PLATFORM".into())
}
