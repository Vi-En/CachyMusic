use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub category: String,
    pub jack_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usb_audio_class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vid_pid: Option<String>,
    pub is_external_dac: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_sample_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bit_depth: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channels: Option<u8>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevicesResponse {
    pub has_external_dac: bool,
    pub is_usb_dac: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_candidate: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_candidate_category: Option<String>,
    pub devices: Vec<AudioDeviceInfo>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareVolumeResponse {
    pub success: bool,
    pub available: bool,
    pub backend: String,
    pub volume: f64,
    pub muted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_device: Option<String>,
    pub is_external_dac: bool,
    pub devices: Vec<AudioDeviceInfo>,
}

pub fn hardware_topology_signature() -> String {
    platform::topology_signature()
}

pub fn enumerate_audio_devices() -> AudioDevicesResponse {
    let devices = platform::enumerate_devices();
    let usb = devices.iter().find(|d| d.category == "usb-dac");
    let wired = devices.iter().find(|d| d.category == "wired");
    let external = devices.iter().find(|d| d.is_external_dac);
    let preferred = usb.or(wired).or(external).or_else(|| devices.first());

    AudioDevicesResponse {
        has_external_dac: usb.is_some() || wired.is_some() || external.is_some(),
        is_usb_dac: usb.is_some(),
        preferred_candidate: preferred.map(|d| d.name.clone()),
        preferred_candidate_category: preferred.map(|d| d.category.clone()),
        devices,
    }
}

pub fn hardware_volume_status() -> HardwareVolumeResponse {
    let devs = enumerate_audio_devices();
    let (available, backend, volume, muted) = platform::get_volume();
    HardwareVolumeResponse {
        success: true,
        available,
        backend,
        volume,
        muted,
        active_device: devs.preferred_candidate.clone(),
        is_external_dac: devs.has_external_dac,
        devices: devs.devices,
    }
}

pub fn hardware_volume_set(level: f64) -> HardwareVolumeResponse {
    if !level.is_finite() {
        let mut st = hardware_volume_status();
        st.success = false;
        return st;
    }
    let clamped = level.clamp(0.0, 1.5);
    let ok = platform::set_volume(clamped);
    let mut st = hardware_volume_status();
    st.success = ok;
    st
}

pub fn hardware_volume_toggle_mute() -> HardwareVolumeResponse {
    let ok = platform::toggle_mute();
    let mut st = hardware_volume_status();
    st.success = ok;
    st
}

#[cfg(target_os = "linux")]
mod platform {
    use super::AudioDeviceInfo;
    use alsa::mixer::{Mixer, SelemChannelId, SelemId};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    pub fn parse_proc_stream0(content: &str) -> (Option<u32>, Option<u8>, Option<u8>) {
        let mut max_rate: Option<u32> = None;
        let mut max_bits: Option<u8> = None;
        let mut max_ch: Option<u8> = None;
        let mut in_playback = !content.contains("Capture:") && !content.contains("Playback:");

        for line in content.lines() {
            let trimmed = line.trim();
            if trimmed == "Playback:" || trimmed.starts_with("Playback:") {
                in_playback = true;
                continue;
            }
            if trimmed == "Capture:" || trimmed.starts_with("Capture:") {
                in_playback = false;
                continue;
            }
            if !in_playback {
                continue;
            }
            if let Some(rest) = trimmed.strip_prefix("Rates:") {
                for tok in rest.split(|c: char| c == ',' || c.is_whitespace()) {
                    let clean = tok.trim_end_matches("Hz").trim();
                    if let Ok(r) = clean.parse::<u32>() {
                        if (8000..=1_536_000).contains(&r) {
                            max_rate = Some(max_rate.map_or(r, |m| m.max(r)));
                        }
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("Bits:") {
                if let Ok(b) = rest.trim().parse::<u8>() {
                    if (8..=64).contains(&b) {
                        max_bits = Some(max_bits.map_or(b, |m| m.max(b)));
                    }
                }
            } else if trimmed.starts_with("Format:") {
                for bits in [32u8, 24u8, 16u8] {
                    if trimmed.contains(&format!("S{bits}")) {
                        max_bits = Some(max_bits.map_or(bits, |m| m.max(bits)));
                    }
                }
            } else if let Some(rest) = trimmed.strip_prefix("Channels:") {
                if let Ok(ch) = rest.trim().parse::<u8>() {
                    if (1..=32).contains(&ch) {
                        max_ch = Some(max_ch.map_or(ch, |m| m.max(ch)));
                    }
                }
            }
        }
        (max_rate, max_bits, max_ch)
    }

    pub fn card_has_playback(asound_card_dir: &Path, stream0_txt: &str) -> bool {
        if stream0_txt.contains("Playback:") {
            return true;
        }
        if let Ok(entries) = fs::read_dir(asound_card_dir) {
            for e in entries.filter_map(Result::ok) {
                if let Some(name) = e.file_name().to_str() {
                    if name.starts_with("pcm") && name.ends_with('p') {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub fn topology_signature() -> String {
        let mut sig = String::with_capacity(256);
        if let Ok(cards) = fs::read_to_string("/proc/asound/cards") {
            sig.push_str(&cards);
        }
        if let Ok(rd) = fs::read_dir("/sys/bus/usb/devices") {
            let mut entries: Vec<String> = rd
                .filter_map(Result::ok)
                .filter_map(|e| {
                    let p = e.path();
                    let vid = fs::read_to_string(p.join("idVendor")).ok()?;
                    let pid = fs::read_to_string(p.join("idProduct")).ok()?;
                    Some(format!("{}:{}:{}", e.file_name().to_string_lossy(), vid.trim(), pid.trim()))
                })
                .collect();
            entries.sort();
            for item in entries {
                sig.push('|');
                sig.push_str(&item);
            }
        }
        sig
    }

    fn find_usb_device_dir(sound_card_path: &Path) -> Option<PathBuf> {
        let dev_link = fs::canonicalize(sound_card_path.join("device")).ok()?;
        let mut cur: Option<&Path> = Some(dev_link.as_path());
        for _ in 0..5 {
            let p = cur?;
            if p.join("idVendor").is_file() && p.join("idProduct").is_file() {
                return Some(p.to_path_buf());
            }
            cur = p.parent();
        }
        None
    }

    fn read_trimmed(p: &Path) -> Option<String> {
        fs::read_to_string(p)
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn detect_usb_audio_class(usb_dir: &Path) -> Option<String> {
        let entries = fs::read_dir(usb_dir).ok()?;
        for entry in entries.filter_map(Result::ok) {
            let p = entry.path();
            if !p.is_dir() {
                continue;
            }
            if let Some(cls) = read_trimmed(&p.join("bInterfaceClass")) {
                if cls.eq_ignore_ascii_case("01") {
                    let proto = read_trimmed(&p.join("bInterfaceProtocol")).unwrap_or_default();
                    return Some(match proto.as_str() {
                        "20" | "0x20" => "UAC2".to_string(),
                        "30" | "0x30" => "UAC3".to_string(),
                        _ => "UAC1".to_string(),
                    });
                }
            }
        }
        None
    }

    fn detect_active_jack_on_card(card_idx: &str) -> Option<(String, String)> {
        if let Ok(out) = Command::new("amixer")
            .args(["-c", card_idx, "contents"])
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let mut current_name = String::new();
                for line in text.lines() {
                    if line.contains("name='") {
                        current_name = line.to_string();
                    } else if line.trim_start().starts_with(": values=on") {
                        let lower = current_name.to_ascii_lowercase();
                        if lower.contains("headphone") || lower.contains("headset") {
                            return Some(("wired".to_string(), "3.5mm Wired".to_string()));
                        } else if lower.contains("line out") {
                            return Some(("wired".to_string(), "Line Out".to_string()));
                        } else if lower.contains("spdif") || lower.contains("iec958") {
                            return Some(("digital".to_string(), "S/PDIF".to_string()));
                        } else if lower.contains("hdmi") || lower.contains("displayport") {
                            return Some(("digital".to_string(), "HDMI".to_string()));
                        }
                    }
                }
            }
        }
        None
    }

    pub fn enumerate_devices() -> Vec<AudioDeviceInfo> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir("/sys/class/sound") else {
            return out;
        };
        let mut cards: Vec<(u32, PathBuf)> = Vec::new();
        for entry in entries.filter_map(Result::ok) {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if let Some(num_str) = s.strip_prefix("card") {
                if let Ok(num) = num_str.parse::<u32>() {
                    cards.push((num, entry.path()));
                }
            }
        }
        cards.sort_by_key(|(n, _)| *n);

        for (num, card_path) in cards {
            let num_str = num.to_string();
            let asound_dir = PathBuf::from(format!("/proc/asound/card{num}"));
            let stream0_txt = fs::read_to_string(asound_dir.join("stream0")).unwrap_or_default();
            if !card_has_playback(&asound_dir, &stream0_txt) {
                continue;
            }

            let card_id = read_trimmed(&card_path.join("id")).unwrap_or_else(|| format!("card{num}"));
            let (mut max_sr, mut max_bits, mut ch) = parse_proc_stream0(&stream0_txt);

            let usb_dir = find_usb_device_dir(&card_path);
            let (vid_pid, usb_name, uac) = if let Some(ref ud) = usb_dir {
                let vid = read_trimmed(&ud.join("idVendor")).unwrap_or_default();
                let pid = read_trimmed(&ud.join("idProduct")).unwrap_or_default();
                let vp = if !vid.is_empty() && !pid.is_empty() {
                    Some(format!("{}:{}", vid.to_ascii_uppercase(), pid.to_ascii_uppercase()))
                } else {
                    None
                };
                let mfg = read_trimmed(&ud.join("manufacturer"));
                let prod = read_trimmed(&ud.join("product"));
                let full_name = match (mfg, prod) {
                    (Some(m), Some(p)) if !p.to_ascii_lowercase().contains(&m.to_ascii_lowercase()) => {
                        format!("{m} {p}")
                    }
                    (_, Some(p)) => p,
                    (Some(m), None) => m,
                    (None, None) => card_id.clone(),
                };
                let speed = read_trimmed(&ud.join("speed")).unwrap_or_default();
                let uac = detect_usb_audio_class(ud).or_else(|| {
                    if speed == "480" || speed == "5000" {
                        Some("UAC2".to_string())
                    } else {
                        Some("UAC1".to_string())
                    }
                });
                (vp, Some(full_name), uac)
            } else {
                (None, None, None)
            };

            let display_name = usb_name.unwrap_or_else(|| {
                read_trimmed(&asound_dir.join("id")).unwrap_or_else(|| card_id.clone())
            });
            let lower_name = display_name.to_ascii_lowercase();

            let (category, jack_type, is_ext) = if vid_pid.is_some() || stream0_txt.contains("USB") {
                let jack = if lower_name.contains("type-c") || lower_name.contains("usb-c") {
                    "USB-C DAC"
                } else {
                    "USB DAC / DSP"
                };
                ("usb-dac".to_string(), jack.to_string(), true)
            } else if let Some((cat, jack)) = detect_active_jack_on_card(&num_str) {
                let ext = cat == "wired" || cat == "digital";
                (cat, jack, ext)
            } else if lower_name.contains("hdmi") || lower_name.contains("nvidia") {
                ("digital".to_string(), "HDMI".to_string(), false)
            } else {
                ("builtin".to_string(), "Built-in".to_string(), false)
            };

            if max_sr.is_none() {
                max_sr = Some(48000);
            }
            if max_bits.is_none() {
                max_bits = Some(if matches!(max_sr, Some(r) if r >= 88200) { 24 } else { 16 });
            }
            if ch.is_none() {
                ch = Some(2);
            }

            out.push(AudioDeviceInfo {
                id: format!("alsa:card{num}"),
                name: display_name,
                category,
                jack_type,
                usb_audio_class: uac,
                vid_pid,
                is_external_dac: is_ext,
                max_sample_rate: max_sr,
                max_bit_depth: max_bits,
                channels: ch,
            });
        }

        if let Ok(pw_out) = Command::new("pactl").args(["list", "sinks"]).output() {
            if pw_out.status.success() {
                let txt = String::from_utf8_lossy(&pw_out.stdout);
                for block in txt.split("Sink #").skip(1) {
                    let is_bt = block.contains("bluez") || block.contains("Bluetooth");
                    if !is_bt {
                        continue;
                    }
                    let desc = block
                        .lines()
                        .find_map(|l| l.trim().strip_prefix("Description:"))
                        .map(str::trim)
                        .unwrap_or("Bluetooth Audio");
                    let running = block.contains("State: RUNNING") || block.contains("State: IDLE");
                    if running {
                        out.push(AudioDeviceInfo {
                            id: format!("bt:{}", desc.to_ascii_lowercase().replace(' ', "_")),
                            name: desc.to_string(),
                            category: "bluetooth".to_string(),
                            jack_type: "Bluetooth".to_string(),
                            usb_audio_class: None,
                            vid_pid: None,
                            is_external_dac: false,
                            max_sample_rate: Some(48000),
                            max_bit_depth: Some(24),
                            channels: Some(2),
                        });
                    }
                }
            }
        }

        out
    }

    fn with_alsa_selem<T, F: FnOnce(&alsa::mixer::Selem<'_>) -> Option<T>>(f: F) -> Option<T> {
        for card in ["default", "hw:0", "hw:1"] {
            let Ok(mixer) = Mixer::new(card, false) else {
                continue;
            };
            for elem_name in ["Master", "PCM", "Headphone", "Speaker"] {
                let sid = SelemId::new(elem_name, 0);
                if let Some(selem) = mixer.find_selem(&sid) {
                    if selem.has_playback_volume() {
                        return f(&selem);
                    }
                }
            }
        }
        None
    }

    pub fn get_volume() -> (bool, String, f64, bool) {
        if let Ok(out) = Command::new("wpctl")
            .args(["get-volume", "@DEFAULT_AUDIO_SINK@"])
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                if let Some(after) = s.trim().strip_prefix("Volume:") {
                    let muted = after.contains("[MUTED]");
                    let num_str = after.split_whitespace().next().unwrap_or("1.0");
                    if let Ok(vol) = num_str.parse::<f64>() {
                        return (true, "pipewire-wpctl".to_string(), vol, muted);
                    }
                }
            }
        }
        if let Ok(out) = Command::new("pactl")
            .args(["get-sink-volume", "@DEFAULT_SINK@"])
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout);
                if let Some(pct_tok) = s.split('%').next() {
                    if let Some(last_num) = pct_tok.split_whitespace().last() {
                        if let Ok(pct) = last_num.parse::<f64>() {
                            let muted = Command::new("pactl")
                                .args(["get-sink-mute", "@DEFAULT_SINK@"])
                                .output()
                                .ok()
                                .map(|m| String::from_utf8_lossy(&m.stdout).contains("yes"))
                                .unwrap_or(false);
                            return (true, "pulse-pactl".to_string(), pct / 100.0, muted);
                        }
                    }
                }
            }
        }
        if let Some((vol, muted)) = with_alsa_selem(|selem| {
            let (min, max) = selem.get_playback_volume_range();
            if max <= min {
                return None;
            }
            let cur = selem.get_playback_volume(SelemChannelId::FrontLeft).ok()?;
            let ratio = ((cur - min) as f64 / (max - min) as f64).clamp(0.0, 1.0);
            let muted = if selem.has_playback_switch() {
                selem
                    .get_playback_switch(SelemChannelId::FrontLeft)
                    .map(|sw| sw == 0)
                    .unwrap_or(false)
            } else {
                false
            };
            Some((ratio, muted))
        }) {
            return (true, "alsa-native".to_string(), vol, muted);
        }
        (false, "none".to_string(), 1.0, false)
    }

    pub fn set_volume(level: f64) -> bool {
        let pct_str = format!("{:.2}", level);
        if Command::new("wpctl")
            .args(["set-volume", "@DEFAULT_AUDIO_SINK@", &pct_str])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return true;
        }
        let pct_int = format!("{}%", (level * 100.0).round() as i32);
        if Command::new("pactl")
            .args(["set-sink-volume", "@DEFAULT_SINK@", &pct_int])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return true;
        }
        with_alsa_selem(|selem| {
            let (min, max) = selem.get_playback_volume_range();
            if max <= min {
                return None;
            }
            let target = min + ((level.clamp(0.0, 1.0) * (max - min) as f64).round() as i64);
            selem.set_playback_volume_all(target).ok()?;
            Some(true)
        })
        .unwrap_or(false)
    }

    pub fn toggle_mute() -> bool {
        if Command::new("wpctl")
            .args(["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return true;
        }
        if Command::new("pactl")
            .args(["set-sink-mute", "@DEFAULT_SINK@", "toggle"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return true;
        }
        with_alsa_selem(|selem| {
            if !selem.has_playback_switch() {
                return None;
            }
            let cur = selem.get_playback_switch(SelemChannelId::FrontLeft).ok()?;
            let next = if cur == 0 { 1 } else { 0 };
            selem.set_playback_switch_all(next).ok()?;
            Some(true)
        })
        .unwrap_or(false)
    }
}

#[cfg(windows)]
mod platform {
    use super::AudioDeviceInfo;
    use windows::core::{BSTR, GUID, PROPVARIANT};
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
        DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED, STGM_READ,
    };
    use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

    // PKEY_Device_FriendlyName {A45C254E-DF1C-4EFD-8020-67D146A850E0}, 14
    const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 14,
    };
    // PKEY_Device_EnumeratorName {A45C254E-DF1C-4EFD-8020-67D146A850E0}, 24
    const PKEY_DEVICE_ENUMERATOR_NAME: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0xa45c254e_df1c_4efd_8020_67d146a850e0),
        pid: 24,
    };
    // PKEY_AudioEndpoint_FormFactor {1DA5D803-D492-4EDD-8C23-E0C0FFEE7F0E}, 0
    const PKEY_AUDIO_ENDPOINT_FORM_FACTOR: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x1da5d803_d492_4edd_8c23_e0c0ffee7f0e),
        pid: 0,
    };
    // PKEY_Device_InstanceId {78C34FC8-104A-4ACA-9EA4-524D52996E57}, 256
    const PKEY_DEVICE_INSTANCE_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x78c34fc8_104a_4aca_9ea4_524d52996e57),
        pid: 256,
    };

    struct ComGuard {
        initialized: bool,
    }
    impl ComGuard {
        fn enter() -> Self {
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            Self {
                initialized: hr.is_ok(),
            }
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.initialized {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    fn prop_to_string(pv: &PROPVARIANT) -> Option<String> {
        BSTR::try_from(pv)
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.trim().is_empty())
    }

    fn has_word_token(haystack_lower: &str, token: &str) -> bool {
        haystack_lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| w == token)
    }

    fn extract_vid_pid(instance_id: &str) -> Option<String> {
        let up = instance_id.to_ascii_uppercase();
        let vid_idx = up.find("VID_")?;
        let pid_idx = up.find("PID_")?;
        let vid = up.get(vid_idx + 4..vid_idx + 8)?;
        let pid = up.get(pid_idx + 4..pid_idx + 8)?;
        if vid.chars().all(|c| c.is_ascii_hexdigit()) && pid.chars().all(|c| c.is_ascii_hexdigit()) {
            Some(format!("{vid}:{pid}"))
        } else {
            None
        }
    }

    pub fn topology_signature() -> String {
        let _com = ComGuard::enter();
        let mut ids = Vec::new();
        unsafe {
            if let Ok(enumerator) = CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                if let Ok(col) = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                    let count = col.GetCount().unwrap_or(0);
                    for i in 0..count {
                        if let Ok(dev) = col.Item(i) {
                            if let Ok(pw) = dev.GetId() {
                                if let Ok(s) = pw.to_string() {
                                    ids.push(s);
                                }
                                CoTaskMemFree(Some(pw.0 as *const core::ffi::c_void));
                            }
                        }
                    }
                }
            }
        }
        ids.sort();
        ids.join("|")
    }

    pub fn enumerate_devices() -> Vec<AudioDeviceInfo> {
        let _com = ComGuard::enter();
        let mut list = Vec::new();
        unsafe {
            let Ok(enumerator): Result<IMMDeviceEnumerator, _> =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            else {
                return list;
            };
            let Ok(collection) = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else {
                return list;
            };
            let count = collection.GetCount().unwrap_or(0);
            for i in 0..count {
                let Ok(dev) = collection.Item(i) else { continue };
                let id = match dev.GetId() {
                    Ok(pw) => {
                        let s = pw.to_string().unwrap_or_else(|_| format!("wasapi:{i}"));
                        CoTaskMemFree(Some(pw.0 as *const core::ffi::c_void));
                        s
                    }
                    Err(_) => format!("wasapi:{i}"),
                };
                let Ok(props) = dev.OpenPropertyStore(STGM_READ) else { continue };

                let mut name = format!("Audio Output {}", i + 1);
                if let Ok(pv) = props.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) {
                    if let Some(s) = prop_to_string(&pv) {
                        name = s;
                    }
                }

                let mut enum_name = String::new();
                if let Ok(pv) = props.GetValue(&PKEY_DEVICE_ENUMERATOR_NAME) {
                    if let Some(s) = prop_to_string(&pv) {
                        enum_name = s;
                    }
                }

                let mut instance_id = String::new();
                if let Ok(pv) = props.GetValue(&PKEY_DEVICE_INSTANCE_ID) {
                    if let Some(s) = prop_to_string(&pv) {
                        instance_id = s;
                    }
                }

                let mut form_factor = 0u32;
                if let Ok(pv) = props.GetValue(&PKEY_AUDIO_ENDPOINT_FORM_FACTOR) {
                    if let Ok(v) = u32::try_from(&pv) {
                        form_factor = v;
                    }
                }

                let mut sr = Some(48000u32);
                let mut bits = Some(16u8);
                let mut ch = Some(2u8);
                if let Ok(client) = dev.Activate::<IAudioClient>(CLSCTX_ALL, None) {
                    if let Ok(fmt) = client.GetMixFormat() {
                        if !fmt.is_null() {
                            let wf = std::ptr::read_unaligned(fmt);
                            let n_channels = wf.nChannels;
                            let samples_per_sec = wf.nSamplesPerSec;
                            let bits_per_sample = wf.wBitsPerSample;
                            if (1..=32).contains(&n_channels) {
                                ch = Some(n_channels as u8);
                            }
                            if (8000..=1_536_000).contains(&samples_per_sec) {
                                sr = Some(samples_per_sec);
                            }
                            if (8..=64).contains(&bits_per_sample) {
                                bits = Some(bits_per_sample as u8);
                            }
                            CoTaskMemFree(Some(fmt as *const core::ffi::c_void));
                        }
                    }
                }

                let vid_pid = extract_vid_pid(&instance_id);
                let upper_inst = instance_id.to_ascii_uppercase();
                let upper_enum = enum_name.to_ascii_uppercase();
                let lower_name = name.to_ascii_lowercase();
                let is_usb = upper_enum == "USB"
                    || upper_enum == "USBAUDIO"
                    || upper_inst.contains("\\USB")
                    || upper_inst.contains("USB#")
                    || has_word_token(&lower_name, "usb")
                    || has_word_token(&lower_name, "dac");
                let is_bt = upper_enum.starts_with("BTH")
                    || upper_inst.contains("BTHENUM")
                    || upper_inst.contains("BTHHFENUM")
                    || lower_name.contains("bluetooth");

                let (category, jack_type, is_ext, uac) = if is_usb {
                    let jack = if lower_name.contains("type-c") || lower_name.contains("usb-c") {
                        "USB-C DAC"
                    } else {
                        "USB DAC / DSP"
                    };
                    let uac_ver = if matches!(sr, Some(r) if r >= 96000) || matches!(bits, Some(b) if b >= 24) {
                        Some("UAC2".to_string())
                    } else {
                        Some("UAC1".to_string())
                    };
                    ("usb-dac".to_string(), jack.to_string(), true, uac_ver)
                } else if is_bt {
                    ("bluetooth".to_string(), "Bluetooth".to_string(), false, None)
                } else if form_factor == 3 || form_factor == 5 || lower_name.contains("headphone") || lower_name.contains("headset") {
                    ("wired".to_string(), "3.5mm Wired".to_string(), true, None)
                } else if form_factor == 2 {
                    ("wired".to_string(), "Line Out".to_string(), true, None)
                } else if form_factor == 4 {
                    ("digital".to_string(), "S/PDIF".to_string(), true, None)
                } else if form_factor == 6 {
                    ("digital".to_string(), "HDMI".to_string(), false, None)
                } else {
                    ("builtin".to_string(), "Built-in".to_string(), false, None)
                };

                list.push(AudioDeviceInfo {
                    id,
                    name,
                    category,
                    jack_type,
                    usb_audio_class: uac,
                    vid_pid,
                    is_external_dac: is_ext,
                    max_sample_rate: sr,
                    max_bit_depth: bits,
                    channels: ch,
                });
            }
        }
        list
    }

    fn with_endpoint_volume<T, F: FnOnce(&IAudioEndpointVolume) -> Option<T>>(f: F) -> Option<T> {
        let _com = ComGuard::enter();
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
            let dev = enumerator.GetDefaultAudioEndpoint(eRender, eConsole).ok()?;
            let vol: IAudioEndpointVolume = dev.Activate(CLSCTX_ALL, None).ok()?;
            f(&vol)
        }
    }

    pub fn get_volume() -> (bool, String, f64, bool) {
        if let Some((v, m)) = with_endpoint_volume(|ep| unsafe {
            let level = ep.GetMasterVolumeLevelScalar().ok()? as f64;
            let mute = ep.GetMute().ok()?.as_bool();
            Some((level, mute))
        }) {
            return (true, "wasapi-endpoint".to_string(), v, m);
        }
        (false, "none".to_string(), 1.0, false)
    }

    pub fn set_volume(level: f64) -> bool {
        let clamped = level.clamp(0.0, 1.0) as f32;
        with_endpoint_volume(|ep| unsafe {
            ep.SetMasterVolumeLevelScalar(clamped, std::ptr::null()).ok()?;
            Some(true)
        })
        .unwrap_or(false)
    }

    pub fn toggle_mute() -> bool {
        with_endpoint_volume(|ep| unsafe {
            let cur = ep.GetMute().ok()?.as_bool();
            ep.SetMute(!cur, std::ptr::null()).ok()?;
            Some(true)
        })
        .unwrap_or(false)
    }
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
mod platform {
    use super::AudioDeviceInfo;

    pub fn topology_signature() -> String {
        String::new()
    }
    pub fn enumerate_devices() -> Vec<AudioDeviceInfo> {
        Vec::new()
    }
    pub fn get_volume() -> (bool, String, f64, bool) {
        (false, "none".to_string(), 1.0, false)
    }
    pub fn set_volume(_level: f64) -> bool {
        false
    }
    pub fn toggle_mute() -> bool {
        false
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::platform::{card_has_playback, parse_proc_stream0};
    use std::fs::{self, File};

    #[test]
    fn parses_usb_dac_stream0_playback_only() {
        let sample = r#"
FiiO K7 at usb-0000:00:14.0-2, high speed : USB Audio

Playback:
  Status: Stop
  Interface 1
    Altset 1
    Format: S32_LE
    Channels: 2
    Endpoint: 0x01 OUT (ASYNC)
    Rates: 44100, 48000, 88200, 96000, 176400, 192000, 384000
    Bits: 32

Capture:
  Status: Stop
  Interface 2
    Rates: 768000
    Bits: 16
"#;
        let (sr, bits, ch) = parse_proc_stream0(sample);
        assert_eq!(sr, Some(384000));
        assert_eq!(bits, Some(32));
        assert_eq!(ch, Some(2));
    }

    #[test]
    fn rejects_capture_only_usb_microphone_or_webcam() {
        let base = std::env::temp_dir().join(format!("cachy_pcm_cap_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        File::create(base.join("pcm0c")).unwrap();

        let cap_only_stream = "USB Mic : USB Audio\n\nCapture:\n  Status: Stop\n  Rates: 48000\n";
        assert!(!card_has_playback(&base, cap_only_stream));

        File::create(base.join("pcm0p")).unwrap();
        assert!(card_has_playback(&base, cap_only_stream));

        let _ = fs::remove_dir_all(&base);
    }
}
