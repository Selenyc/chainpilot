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
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default)]
pub struct ScheduleConfig {
    pub enabled: bool,
    pub time_hhmm: String,
    pub weekdays: Vec<u8>,
}

impl Default for ScheduleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            time_hhmm: "05:00".into(),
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
    pub steps: Vec<StepConfig>,
    pub schedule: ScheduleConfig,
    pub post_action: PostActionConfig,
    pub notification: NotificationConfig,
    pub autostart: bool,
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
        if time.len() != 5
            || chrono::NaiveTime::parse_from_str(time, "%H:%M").is_err()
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
        Ok(())
    }
}

#[derive(Clone)]
pub struct Paths {
    pub config_dir: PathBuf,
    pub log_dir: PathBuf,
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
        })
    }

    pub fn load_config(&self) -> Result<Config> {
        load_json(&self.config_dir.join("config.json"), Config::validate)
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
                "05:00"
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
