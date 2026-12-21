use crate::config::WindowMaterial;
use windows_sys::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMSBT_MAINWINDOW, DWMSBT_NONE, DWMSBT_TRANSIENTWINDOW,
    DWMWA_SYSTEMBACKDROP_TYPE,
};
use winreg::{enums::HKEY_CURRENT_USER, RegKey};

// Only reveal the WebView background after DWM accepted the request. A failed
// backdrop must never turn into an accidentally see-through task list.
#[tauri::command]
pub fn set_window_material(
    window: tauri::WebviewWindow,
    material: WindowMaterial,
) -> Result<Option<&'static str>, String> {
    let disabled = material != WindowMaterial::Solid
        && RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
            .and_then(|key| key.get_value::<u32, _>("EnableTransparency"))
            .is_ok_and(|value| value == 0);
    let backdrop = match material {
        _ if disabled => DWMSBT_NONE,
        WindowMaterial::Mica => DWMSBT_MAINWINDOW,
        WindowMaterial::Acrylic => DWMSBT_TRANSIENTWINDOW,
        WindowMaterial::Transparent | WindowMaterial::Solid => DWMSBT_NONE,
    };
    let hwnd = window.hwnd().map_err(|err| err.to_string())?.0;
    // The attribute takes one DWM_SYSTEMBACKDROP_TYPE (32 bits). Changing it
    // on the existing HWND also clears the previous Mica or Acrylic brush.
    let status = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE as u32,
            (&raw const backdrop).cast(),
            std::mem::size_of_val(&backdrop) as u32,
        )
    };
    Ok(if disabled {
        Some("Windows 已关闭透明效果，当前使用纯色。可在系统的「个性化 → 颜色」中开启。")
    } else if status < 0 && backdrop != DWMSBT_NONE {
        Some("系统暂时无法显示该材质，已使用纯色。云母和磨砂玻璃需要 Windows 11 22H2 或更高版本。")
    } else {
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::UiConfig;

    #[test]
    fn material_is_independent_of_theme_and_backward_compatible() {
        let legacy: UiConfig = serde_json::from_str(r#"{"theme":"dark"}"#).unwrap();
        assert_eq!(legacy.material, WindowMaterial::Mica);
        assert_eq!(legacy.transparency, 20);
        for name in ["mica", "acrylic", "transparent", "solid"] {
            let mut ui: UiConfig = serde_json::from_value(
                serde_json::json!({"theme":"light","material":name,"transparency":31}),
            )
            .unwrap();
            ui.theme = "dark".into();
            let saved = serde_json::to_value(ui).unwrap();
            assert_eq!(saved["material"], name);
            assert_eq!(saved["transparency"], 31);
        }
        let unknown: UiConfig = serde_json::from_str(r#"{"material":"unknown"}"#).unwrap();
        assert_eq!(unknown.material, WindowMaterial::Solid);
    }
}
