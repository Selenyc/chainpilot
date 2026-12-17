//! Discovery never launches an executable. Look only in known locations unless
//! the user supplies additional search roots or explicit per-game overrides.
use super::{Request, Result};
use crate::config::{Config, StepConfig};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
use winreg::{
    enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
    RegKey,
};

#[derive(Deserialize, Serialize)]
pub struct Command {
    pub exe: String,
    args: Vec<String>,
    cwd: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct Entry {
    pub id: String,
    pub requires_admin: bool,
    pub name: String,
    pub tool: String,
    pub game_files: Vec<String>,
    game_dirs: Vec<String>,
    tool_dirs: Vec<String>,
    pub commands: Vec<Command>,
    minutes: u32,
    pub hint: String,
    pub release: serde_json::Value,
}

pub fn entries() -> Vec<Entry> {
    serde_json::from_str(include_str!("../../../setup/catalog.json")).expect("tested catalog")
}

#[derive(Serialize)]
pub struct Match {
    pub id: String,
    name: String,
    tool: String,
    hint: String,
    pub games: Vec<PathBuf>,
    pub tools: Vec<PathBuf>,
    pub step: Option<StepConfig>,
    pub state: &'static str,
    pub selected: bool,
    pub interactive_only: bool,
    pub requires_admin: bool,
    pub step_ids: Vec<String>,
    pub release: serde_json::Value,
    pub markers: Vec<String>,
}

fn key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

pub fn local(path: &Path) -> bool {
    let s = path.as_os_str().to_string_lossy();
    path.is_absolute()
        && s.as_bytes().get(1) == Some(&b':')
        && !s[2..].contains(':')
        && !path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
}

pub(crate) fn regular(path: &Path, dir: bool) -> bool {
    // Do not recurse into junctions/cloud placeholders.
    path.symlink_metadata().is_ok_and(|m| {
        m.file_attributes() & 0x400 == 0 && if dir { m.is_dir() } else { m.is_file() }
    })
}

pub(crate) fn fixed_local_file(path: &Path) -> bool {
    let Some(root) = path.ancestors().last() else {
        return false;
    };
    (unsafe { GetDriveTypeW(crate::job_runner::wide(root).as_ptr()) == 3 })
        && path.ancestors().skip(1).all(|dir| regular(dir, true))
}

fn standard_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for letter in b'C'..=b'Z' {
        let path = PathBuf::from(format!("{}:\\", letter as char));
        if unsafe { GetDriveTypeW(crate::job_runner::wide(&path).as_ptr()) } == 3 {
            roots.push(path);
        }
    }
    for var in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(dir) = env::var_os(var) {
            roots.push(PathBuf::from(dir));
        }
    }
    let mut result = Vec::new();
    for base in roots {
        for sub in [
            "",
            "Games",
            "Tools",
            "Programs",
            "Steam/steamapps/common",
            "SteamLibrary/steamapps/common",
            "Program Files",
            "Program Files (x86)",
            "游戏",
        ] {
            let p = base.join(sub);
            if regular(&p, true) {
                result.push(p);
            }
        }
    }
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        for root in [
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ] {
            let Ok(list) = RegKey::predef(hive).open_subkey(root) else {
                continue;
            };
            for name in list.enum_keys().flatten() {
                let Ok(app) = list.open_subkey(name) else {
                    continue;
                };
                let Ok(label): std::io::Result<String> = app.get_value("DisplayName") else {
                    continue;
                };
                let label = label.to_lowercase();
                if ![
                    "原神",
                    "genshin",
                    "崩坏",
                    "honkai",
                    "star rail",
                    "绝区零",
                    "zenless",
                    "鸣潮",
                    "wuthering",
                    "neverness",
                    "异环",
                    "mihoyo",
                    "hoyoplay",
                    "米哈游",
                    "bettergi",
                    "ok-ww",
                    "ok-nte",
                    "march7",
                    "onedragon",
                    "maa_bbb",
                ]
                .iter()
                .any(|s| label.contains(s))
                {
                    continue;
                }
                if let Ok(path) = app.get_value::<String, _>("InstallLocation") {
                    let p = PathBuf::from(path.trim_matches('"'));
                    if local(&p) && regular(&p, true) {
                        result.push(p);
                    }
                }
            }
        }
    }
    result
}

fn search(roots: &[PathBuf]) -> Result<Vec<PathBuf>> {
    let mut stack = Vec::new();
    for root in roots {
        if !local(root) || root.parent().is_none() || !regular(root, true) {
            return Err("搜索目录须为存在的本机子目录，不能是整盘、网络位置或链接".into());
        }
        stack.push((root.clone(), 0));
    }
    let mut seen = BTreeSet::new();
    let mut dirs = Vec::new();
    while let Some((dir, depth)) = stack.pop() {
        if !seen.insert(key(&dir)) {
            continue;
        }
        if seen.len() > 4096 {
            return Err("搜索范围太大，请缩小到游戏或助手的安装目录".into());
        }
        if depth < 6 {
            if let Ok(items) = dir.read_dir() {
                for item in items.flatten() {
                    let p = item.path();
                    if item.file_type().is_ok_and(|t| t.is_dir()) && regular(&p, true) {
                        stack.push((p, depth + 1));
                    }
                }
            }
        }
        dirs.push(dir);
    }
    Ok(dirs)
}

fn unique(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut results = BTreeMap::new();
    for p in paths {
        results.entry(key(&p)).or_insert(p);
    }
    results.into_values().collect()
}

impl Entry {
    fn game(&self, path: &Path) -> Option<PathBuf> {
        if path.is_file() {
            return self
                .game_files
                .iter()
                .any(|n| {
                    path.file_name().is_some_and(|p| p.eq_ignore_ascii_case(n))
                        && regular(path, false)
                })
                .then(|| path.into());
        }
        self.game_files
            .iter()
            .map(|file| path.join(file))
            .find(|p| regular(p, false))
    }

    fn previous_root(&self, old: &StepConfig) -> Option<PathBuf> {
        let path = Path::new(&old.command);
        if !local(path) || !regular(path, false) {
            return None;
        }
        self.commands.iter().find_map(|cmd| {
            let suffix = Path::new(&cmd.exe);
            let root = path.ancestors().nth(suffix.components().count())?;
            (key(&root.join(suffix)) == key(path) && self.build(root).is_some())
                .then(|| root.to_owned())
        })
    }

    pub(crate) fn build(&self, root: &Path) -> Option<StepConfig> {
        let launch = self.commands.iter().find(|cmd| {
            regular(&root.join(&cmd.exe), false)
                && cmd
                    .cwd
                    .as_ref()
                    .is_none_or(|cwd| regular(&root.join(cwd).join("main.py"), false))
        })?;
        let exe = root.join(&launch.exe);
        let cwd = launch
            .cwd
            .as_ref()
            .map(|cwd| root.join(cwd))
            .or_else(|| exe.parent().map(Path::to_owned))?;
        Some(StepConfig {
            id: format!("cp.{}", self.id),
            name: format!("{} · {}", self.name, self.tool),
            enabled: false,
            command: exe.to_str()?.replace('/', "\\"),
            args: launch.args.clone(),
            working_dir: Some(cwd.to_str()?.replace('/', "\\")),
            timeout_minutes: self.minutes,
            retry_count: 0,
            retry_delay_secs: 5,
            pre_command: None,
            post_command: None,
            cleanup_processes: vec![],
            detached_children: false,
            group: "游戏日常".into(),
            accent_color: "#0f6cbd".into(),
            icon: "gamepad".into(),
            avatar_path: None,
            setup_game: None,
            needs_admin: false,
            capture_on_failure: false,
        })
    }
}

// Match explicit IDs first. Never use heuristics to replace a command or grant UAC.
pub fn game_id(step: &StepConfig) -> Option<&'static str> {
    const GAMES: [(&str, &[&str]); 6] = [
        (
            "starrail",
            &[
                "星铁",
                "星穹铁道",
                "三月七",
                "starrail",
                "star rail",
                "march7th",
                "m7a",
            ],
        ),
        (
            "genshin",
            &["原神", "genshin", "yuanshen", "bettergi", "bgi"],
        ),
        ("ww", &["鸣潮", "ok-ww", "wuthering waves"]),
        ("nte", &["异环", "ok-nte", "htgame"]),
        ("bh3", &["崩坏3", "崩坏三", "bh3", "mab"]),
        ("zzz", &["绝区零", "zzz", "zenlesszonezero", "onedragon"]),
    ];
    let id = step.id.to_lowercase();
    let suffix = id
        .strip_prefix("cp.")
        .or_else(|| {
            id.split_once('-')
                .filter(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                .map(|(_, s)| s)
        })
        .unwrap_or(&id);
    if let Some((game, _)) = GAMES.iter().find(|(game, _)| *game == suffix) {
        return Some(game);
    }
    if ["prepare", "update", "finish", "cleanup"]
        .iter()
        .any(|key| id.contains(key))
        || std::iter::once(&step.command).chain(&step.args).any(|arg| {
            matches!(
                arg.trim_matches('"')
                    .rsplit(['/', '\\'])
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase()
                    .as_str(),
                "01_cleanup.py" | "02_update.py" | "99_finish.py"
            )
        })
    {
        return None;
    }
    for value in [
        step.name.as_str(),
        step.command.as_str(),
        step.setup_game.as_deref().unwrap_or_default(),
    ] {
        let text = value.to_lowercase();
        let mut found = None;
        for (game, patterns) in GAMES {
            if text
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|t| t == game)
                || patterns.iter().any(|p| {
                    if p.is_ascii() && p.len() <= 3 {
                        text.split(|c: char| !c.is_ascii_alphanumeric())
                            .any(|t| t == *p)
                    } else {
                        text.contains(p)
                    }
                })
            {
                if found.replace(game).is_some() {
                    return None;
                }
            }
        }
        if found.is_some() {
            return found;
        }
    }
    None
}

pub fn interactive(step: &StepConfig) -> bool {
    static ADMIN: std::sync::LazyLock<Vec<String>> = std::sync::LazyLock::new(|| {
        entries()
            .into_iter()
            .filter(|e| e.requires_admin)
            .map(|e| e.id)
            .collect()
    });
    step.needs_admin || game_id(step).is_some_and(|game| ADMIN.iter().any(|id| id == game))
}

// A trial may request UAC only for the fixed adapter and its original arguments.
// Edited commands, hooks, alternate working folders and scripts never use it.
pub fn trial_allowed(step: &StepConfig) -> bool {
    let path = Path::new(&step.command);
    if !interactive(step)
        || !local(path)
        || !regular(path, false)
        || step.retry_count != 0
        || step.pre_command.is_some()
        || step.post_command.is_some()
        || !step.cleanup_processes.is_empty()
        || step.setup_game.is_none()
    {
        return false;
    }
    entries().iter().any(|entry| {
        entry.requires_admin
            && step.id == format!("cp.{}", entry.id)
            && entry
                .previous_root(step)
                .and_then(|root| entry.build(&root))
                .is_some_and(|expected| {
                    expected.command.eq_ignore_ascii_case(&step.command)
                        && expected.args == step.args
                        && expected.working_dir == step.working_dir
                })
    })
}

pub fn scan(config: &Config, req: &Request) -> Result<Vec<Match>> {
    let catalog = entries();
    let ids = req
        .select
        .iter()
        .chain(&req.ready)
        .chain(req.games.keys())
        .chain(req.tools.keys());
    if ids
        .into_iter()
        .any(|id| !catalog.iter().any(|entry| &entry.id == id))
    {
        return Err("游戏编号无效，请使用 zzz、genshin、starrail、ww、nte 或 bh3".into());
    }
    let roots = if req.isolated {
        Vec::new()
    } else {
        standard_roots()
    };
    let extra = search(&req.roots)?;
    let mut game_bases = roots.clone();
    for base in &roots {
        for sub in [
            "miHoYo Launcher/games",
            "HoYoPlay/games",
            "games",
            "HoYoPlay/Games",
        ] {
            let p = base.join(sub);
            if regular(&p, true) {
                game_bases.push(p);
            }
        }
    }
    let mut output = Vec::new();
    for entry in catalog {
        let id = &entry.id;
        let selected = req.select.is_empty() || req.select.contains(id);
        let existing = config.steps.iter().find(|s| s.id == format!("cp.{id}"));
        let previous_game = existing
            .and_then(|s| s.setup_game.as_deref())
            .map(Path::new)
            .filter(|p| local(p))
            .and_then(|p| entry.game(p));
        let games = if let Some(p) = req.games.get(id) {
            if !local(p) || entry.game(p).is_none() {
                return Err(format!("{id} 游戏路径无效"));
            }
            vec![entry.game(p).unwrap()]
        } else if let Some(p) = previous_game {
            vec![p]
        } else {
            let mut found = Vec::new();
            for base in &game_bases {
                for p in std::iter::once(base.clone())
                    .chain(entry.game_dirs.iter().map(|d| base.join(d)))
                {
                    if let Some(p) = entry.game(&p) {
                        found.push(p);
                    }
                }
            }
            for p in &extra {
                if let Some(game) = entry.game(p) {
                    found.push(game);
                }
            }
            unique(found)
        };
        let tools = if let Some(p) = req.tools.get(id) {
            if !local(p) || entry.build(p).is_none() {
                return Err(format!("{id} 助手路径或入口无效"));
            }
            vec![p.clone()]
        } else if let Some(p) = existing.and_then(|s| entry.previous_root(s)) {
            vec![p]
        } else {
            let mut found = Vec::new();
            for base in &roots {
                for p in std::iter::once(base.clone())
                    .chain(entry.tool_dirs.iter().map(|d| base.join(d)))
                {
                    if entry.build(&p).is_some() {
                        found.push(p);
                    }
                }
            }
            for p in &extra {
                if entry.build(p).is_some() {
                    found.push(p.clone());
                }
            }
            if let Some(tool_root) = req.tool_root.as_ref() {
                let p = tool_root.join(id);
                if local(&p) && entry.build(&p).is_some() {
                    found.push(p);
                }
            }
            unique(found)
        };
        let step = if games.len() == 1 && tools.len() == 1 {
            entry.build(&tools[0]).map(|mut step| {
                step.setup_game = Some(games[0].to_string_lossy().replace('/', "\\"));
                step
            })
        } else {
            None
        };
        let step_ids: Vec<_> = config
            .steps
            .iter()
            .filter(|s| {
                game_id(s) == Some(id.as_str())
                    || step
                        .as_ref()
                        .is_some_and(|v| v.command.eq_ignore_ascii_case(&s.command))
            })
            .map(|s| s.id.clone())
            .collect();
        let manual = existing.map_or(!step_ids.is_empty(), |s| s.setup_game.is_none());
        let needs_consent = entry.requires_admin && !config.schedule.allow_elevated;
        let state = if !selected {
            "skipped"
        } else if manual {
            "existing"
        } else if games.is_empty() && existing.is_some() {
            "broken"
        } else if games.is_empty() {
            "missing_game"
        } else if games.len() > 1 {
            "choose_game"
        } else if tools.is_empty() {
            "missing_tool"
        } else if tools.len() > 1 {
            "choose_tool"
        } else if let Some(old) = existing {
            if !Path::new(&old.command).is_file()
                || old
                    .setup_game
                    .as_deref()
                    .is_some_and(|p| !Path::new(p).is_file())
                || old
                    .working_dir
                    .as_ref()
                    .is_some_and(|d| !Path::new(d).is_dir())
            {
                "broken"
            } else if old.enabled {
                "enabled"
            } else {
                "pending"
            }
        } else {
            "available"
        };
        output.push(Match {
            id: id.clone(),
            name: entry.name,
            tool: entry.tool,
            hint: entry.hint,
            games: games
                .iter()
                .map(|p| PathBuf::from(p.to_string_lossy().replace('/', "\\")))
                .collect(),
            tools: tools
                .iter()
                .map(|p| PathBuf::from(p.to_string_lossy().replace('/', "\\")))
                .collect(),
            step,
            state,
            selected,
            interactive_only: needs_consent,
            requires_admin: entry.requires_admin,
            step_ids,
            release: entry.release,
            markers: entry.commands.into_iter().map(|c| c.exe).collect(),
        });
    }
    Ok(output)
}
