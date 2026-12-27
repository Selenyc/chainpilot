use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
};

pub type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StepConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub command: String,
    pub args: Vec<String>,
    pub working_dir: Option<String>,
    pub timeout_minutes: u32,
    pub retry_count: u32,
    pub retry_delay_secs: u32,
    pub pre_command: Option<String>,
    pub post_command: Option<String>,
    pub cleanup_processes: Vec<String>,
    #[serde(default)]
    pub detached_children: bool,
    #[serde(default = "default_group")]
    pub group: String,
    #[serde(default)]
    pub accent_color: String,
    #[serde(default = "default_icon")]
    pub icon: String,
    #[serde(default)]
    pub avatar_path: Option<String>,
    /// Remember the selected executable when discovery used a custom root.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_game: Option<String>,
    /// Explicit user choice after a trial. Does not grant unattended consent.
    #[serde(default)]
    pub needs_admin: bool,
    #[serde(default = "enabled")]
    pub capture_on_failure: bool,
}

fn default_group() -> String {
    "默认分组".into()
}

fn default_icon() -> String {
    "terminal".into()
}

fn enabled() -> bool {
    true
}

fn deserialize_steps<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Vec<StepConfig>, D::Error> {
    const COLORS: [&str; 6] = [
        "#0f6cbd", "#15756b", "#6941a5", "#956118", "#355c9b", "#ad4568",
    ];
    let mut steps = Vec::<StepConfig>::deserialize(deserializer)?;
    for step in &mut steps {
        if step.accent_color.is_empty() {
            let hash = step.id.bytes().fold(0usize, |hash, byte| {
                hash.wrapping_mul(31).wrapping_add(usize::from(byte))
            });
            step.accent_color = COLORS[hash % COLORS.len()].into();
        }
    }
    Ok(steps)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct ScheduleConfig {
    pub manual_only: bool,
    #[serde(default)]
    pub allow_elevated: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recover_launch_failures: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_external_retry: bool,
    pub enabled: bool,
    pub time_hhmm: String,
    pub weekdays: Vec<u8>,
}

impl Default for ScheduleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            manual_only: false,
            allow_elevated: false,
            recover_launch_failures: false,
            allow_external_retry: false,
            time_hhmm: "".into(),
            weekdays: vec![],
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PostAction {
    #[default]
    None,
    Lock,
    DisplayOff,
    Sleep,
    Shutdown,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct PostActionConfig {
    pub action: PostAction,
    pub countdown_secs: u32,
}

impl Default for PostActionConfig {
    fn default() -> Self {
        Self {
            action: PostAction::None,
            countdown_secs: 30,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct NotificationConfig {
    pub desktop_enabled: bool,
    pub webhook_url: String,
    pub webhook_headers: HashMap<String, String>,
    pub webhook_body_template: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Config {
    #[serde(default, deserialize_with = "deserialize_steps")]
    pub steps: Vec<StepConfig>,
    pub schedule: ScheduleConfig,
    pub post_action: PostActionConfig,
    pub notification: NotificationConfig,
    pub autostart: bool,
    pub environment: EnvironmentGuardConfig,
    pub ui: UiConfig,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct EnvironmentGuardConfig {
    pub mute_during_run: bool,
    pub capture_on_failure: bool,
    pub screenshot_retention_days: u32,
    pub check_resolution: bool,
    pub expected_width: u32,
    pub expected_height: u32,
    pub resolution_mismatch_policy: String,
    pub disable_hdr_during_run: bool,
    pub disable_bluetooth_during_run: bool,
}

impl Default for EnvironmentGuardConfig {
    fn default() -> Self {
        Self {
            mute_during_run: false,
            capture_on_failure: false,
            screenshot_retention_days: 14,
            check_resolution: false,
            expected_width: 1920,
            expected_height: 1080,
            resolution_mismatch_policy: "warn".into(),
            disable_hdr_during_run: false,
            disable_bluetooth_during_run: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WindowMaterial {
    #[default]
    Mica,
    Acrylic,
    Transparent,
    // An unknown appearance from another build must not invalidate the task list.
    #[serde(other)]
    Solid,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseAction {
    #[default]
    Ask,
    Tray,
    Quit,
    // An unknown behavior from another build must not invalidate the task list.
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct UiConfig {
    pub theme: String,
    pub material: WindowMaterial,
    pub transparency: u8,
    pub close_action: CloseAction,
}

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            theme: "system".into(),
            material: WindowMaterial::Mica,
            transparency: 20,
            close_action: CloseAction::Ask,
        }
    }
}

impl Config {
    pub fn validate(&self) -> Result<()> {
        let mut ids = HashSet::new();
        for step in &self.steps {
            if step.id.trim().is_empty()
                || !ids.insert(&step.id)
                || step.name.trim().is_empty()
                || step.command.trim().is_empty()
            {
                return Err("每步都需要唯一 ID、名称和执行程序".into());
            }
            if step.command.contains('\0') || step.args.iter().any(|a| a.contains('\0')) {
                return Err("程序或参数包含无效字符".into());
            }
            if !(1..=1440).contains(&step.timeout_minutes)
                || step.retry_count > 20
                || step.retry_delay_secs > 3600
            {
                return Err(format!("步骤「{}」的超时或重试设置超出范围", step.name));
            }
            if let Some(dir) = step.working_dir.as_deref().filter(|dir| !dir.is_empty()) {
                if !Path::new(dir).is_absolute() {
                    return Err(format!("步骤「{}」的工作目录须为绝对路径", step.name));
                }
            }
            if step.cleanup_processes.iter().any(|name| {
                name.len() <= 4
                    || !name.to_ascii_lowercase().ends_with(".exe")
                    || name
                        .chars()
                        .any(|c| "\\/:*?\"<>|".contains(c) || c.is_control())
            }) {
                return Err(format!(
                    "步骤「{}」的清理项须为精确的 .exe 文件名",
                    step.name
                ));
            }
        }
        let time = &self.schedule.time_hhmm;
        let valid_time = if time.is_empty() {
            !self.schedule.enabled
        } else {
            time.len() == 5 && chrono::NaiveTime::parse_from_str(time, "%H:%M").is_ok()
        };
        if !valid_time
            || self
                .schedule
                .weekdays
                .iter()
                .any(|day| !(1..=7).contains(day))
        {
            return Err("定时设置须使用 HH:MM 和 1–7 的星期编号".into());
        }
        if !(5..=3600).contains(&self.post_action.countdown_secs) {
            return Err("收尾倒计时须在 5 至 3600 秒之间".into());
        }
        if !matches!(
            self.environment.resolution_mismatch_policy.as_str(),
            "warn" | "abort"
        ) || self.environment.expected_width == 0
            || self.environment.expected_height == 0
        {
            return Err("分辨率设置须使用正数尺寸和 warn 或 abort 策略".into());
        }
        if !matches!(self.ui.theme.as_str(), "system" | "light" | "dark") {
            return Err("主题须为 system、light 或 dark".into());
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Paths {
    pub config_dir: PathBuf,
    pub log_dir: PathBuf,
    pub screenshot_dir: PathBuf,
}

impl Paths {
    pub fn discover() -> Result<Self> {
        fn locate(key: &str, base: &str, suffix: &str) -> Result<PathBuf> {
            let path = env::var_os(key)
                .map(PathBuf::from)
                .or_else(|| env::var_os(base).map(|root| PathBuf::from(root).join(suffix)))
                .filter(|path| path.is_absolute())
                .ok_or_else(|| format!("{key} 或 {base} 须指向绝对路径"))?;
            fs::create_dir_all(&path).map_err(|err| err.to_string())?;
            Ok(path)
        }
        Ok(Self {
            config_dir: locate("CHAINPILOT_CONFIG_DIR", "APPDATA", "chainpilot")?,
            log_dir: locate("CHAINPILOT_LOG_DIR", "LOCALAPPDATA", "chainpilot\\logs")?,
            screenshot_dir: env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute())
                .ok_or("LOCALAPPDATA 须指向绝对路径")?
                .join(r"chainpilot\screenshots"),
        })
    }

    pub fn load_config(&self) -> Result<Config> {
        let path = self.config_dir.join("config.json");
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Config::default()),
            Err(err) => return Err(format!("读取 config.json 失败：{err}")),
        };
        let parsed = serde_json::from_slice::<Config>(&bytes)
            .map_err(|err| format!("config.json 解析失败：{err}"))
            .and_then(|config| {
                config
                    .validate()
                    .map(|_| config)
                    .map_err(|err| format!("config.json 校验失败：{err}"))
            });
        match parsed {
            Ok(config) => Ok(config),
            Err(error) => {
                let corrupt = path.with_file_name("config.json.corrupt");
                fs::copy(&path, &corrupt)
                    .map_err(|copy| format!("{error}。备份损坏配置失败：{copy}"))?;
                Err(format!("{error}。原文件已保留，备份为 {}", corrupt.display()))
            }
        }
    }
}

pub fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().ok_or("缺少文件目录")?)
        .map_err(|err| err.to_string())?;
    serde_json::to_writer_pretty(&mut temp, value).map_err(|err| err.to_string())?;
    temp.write_all(b"\n")
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|err| err.to_string())?;
    temp.persist(path).map_err(|err| err.to_string())?;
    Ok(())
}

pub fn load_json<T: DeserializeOwned + Default>(
    path: &Path,
    validate: impl FnOnce(&T) -> Result<()>,
) -> Result<T> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(T::default()),
        Err(err) => return Err(err.to_string()),
    };
    if let Ok(value) = serde_json::from_slice::<T>(&bytes) {
        if validate(&value).is_ok() {
            return Ok(value);
        }
    }
    let stem = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data");
    let backup = path.with_file_name(format!(
        "{stem}.{}.broken",
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    fs::rename(path, backup).map_err(|err| err.to_string())?;
    let value = T::default();
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_config_gets_compatible_defaults_and_stable_step_colors() {
        let old_step = |id: &str| {
            serde_json::json!({
                "id": id, "name": id, "enabled": true, "command": "cmd.exe", "args": [],
                "timeout_minutes": 2, "retry_count": 0, "retry_delay_secs": 0,
                "cleanup_processes": []
            })
        };
        let legacy =
            serde_json::json!({ "steps": [old_step("a"), old_step("b")], "autostart": true });
        let config: Config = serde_json::from_value(legacy).unwrap();
        config.validate().unwrap();
        assert!(config.autostart);
        assert!(!config.schedule.allow_elevated);
        assert!(crate::scheduling_allowed(true, &config));
        assert!(!crate::scheduling_allowed(false, &config));
        assert_eq!(config.ui.theme, "system");
        assert_eq!(config.ui.material, WindowMaterial::Mica);
        assert_eq!(config.ui.transparency, 20);
        assert_eq!(config.ui.close_action, CloseAction::Ask);
        let env = &config.environment;
        assert!(
            !env.mute_during_run
                && !env.disable_hdr_during_run
                && !env.disable_bluetooth_during_run
        );
        assert!(!env.check_resolution && !env.capture_on_failure);
        let partial: EnvironmentGuardConfig =
            serde_json::from_str(r#"{"mute_during_run":true}"#).unwrap();
        assert!(!partial.capture_on_failure);
        let opted_in: EnvironmentGuardConfig =
            serde_json::from_str(r#"{"capture_on_failure":true}"#).unwrap();
        assert!(opted_in.capture_on_failure);
        assert_eq!(
            (
                env.screenshot_retention_days,
                env.expected_width,
                env.expected_height
            ),
            (14, 1920, 1080)
        );
        assert_eq!(env.resolution_mismatch_policy, "warn");
        assert_eq!(config.steps[0].group, "默认分组");
        assert_eq!(config.steps[0].icon, "terminal");
        assert_eq!(config.steps[0].avatar_path, None);
        assert!(config.steps[0].capture_on_failure);
        assert!(!config.steps[0].detached_children);
        assert_ne!(config.steps[0].accent_color, config.steps[1].accent_color);
        let mut config = config;
        let avatar = "C:/Users/Example/AppData/Roaming/chainpilot/icons/a.png";
        config.steps[0].avatar_path = Some(avatar.into());
        let serialized = serde_json::to_value(&config).unwrap();
        assert_eq!(serialized["steps"][0]["avatar_path"], avatar);
        assert!(serialized["steps"][1]["avatar_path"].is_null());
        assert_eq!(serialized["steps"][0]["detached_children"], false);
        let roundtrip: Config = serde_json::from_value(serialized).unwrap();
        assert_eq!(roundtrip.steps[0].avatar_path.as_deref(), Some(avatar));
        assert_eq!(roundtrip.steps[1].avatar_path, None);
        assert_eq!(
            config.steps[0].accent_color,
            roundtrip.steps[0].accent_color
        );
    }

    #[test]
    fn close_action_roundtrips_and_tolerates_unknown_values() {
        for (value, expected) in [
            ("ask", CloseAction::Ask),
            ("tray", CloseAction::Tray),
            ("quit", CloseAction::Quit),
        ] {
            let parsed: CloseAction = serde_json::from_value(serde_json::json!(value)).unwrap();
            assert_eq!(parsed, expected);
            assert_eq!(serde_json::to_value(parsed).unwrap(), serde_json::json!(value));
        }
        let unknown: CloseAction =
            serde_json::from_value(serde_json::json!("minimize")).unwrap();
        assert_eq!(unknown, CloseAction::Unknown);
        let config: Config = serde_json::from_value(serde_json::json!({
            "ui": { "close_action": "tray" }
        }))
        .unwrap();
        assert_eq!(config.ui.close_action, CloseAction::Tray);
    }

    #[test]
    fn example_config_is_valid() {
        let config: Config =
            serde_json::from_str(include_str!("../../config.example.json")).unwrap();
        config.validate().unwrap();
        assert!(config.steps.iter().all(|step| step.command == "cmd.exe"));
    }

    #[test]
    fn atomically_replaces_and_reads_config() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut config = Config::default();
        write_json(&path, &config).unwrap();
        config.autostart = true;
        write_json(&path, &config).unwrap();
        assert!(load_json(&path, Config::validate).unwrap().autostart);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn preserves_corrupt_and_invalid_config_before_fallback() {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("bad.json", "{"),
            ("invalid.json", r#"{"schedule":{"time_hhmm":"99:00"}}"#),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, bytes).unwrap();
            assert_eq!(
                load_json(&path, Config::validate)
                    .unwrap()
                    .schedule
                    .time_hhmm,
                ""
            );
            let backup = fs::read_dir(dir.path())
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| {
                    path.file_name()
                        .unwrap()
                        .to_string_lossy()
                        .starts_with(name)
                })
                .unwrap();
            assert_eq!(fs::read_to_string(backup).unwrap(), bytes);
            assert!(!path.exists());
        }
    }
}
