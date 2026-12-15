use super::*;

fn request(mode: Mode) -> Request {
    Request {
        mode,
        isolated: true,
        ..Default::default()
    }
}
fn fixture(dir: &Path, name: &str) -> PathBuf {
    let path = dir.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"not executable").unwrap();
    path
}
fn setup(dir: &Path, mode: Mode) -> Request {
    let mut req = request(mode);
    req.roots.push(dir.join("demo"));
    req
}
fn pair(dir: &Path) {
    fixture(dir, "demo/游戏 星铁/StarRail.exe");
    fixture(dir, "demo/助手 & tools/m7a.exe");
}

#[test]
fn scan_and_verify_are_read_only_and_empty_by_default() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("config");
    let r = execute(&p, request(Mode::Inspect)).unwrap();
    assert!(!p.exists());
    assert_eq!(r.items.len(), 6);
    assert!(r.items.iter().all(|i| i.state == "missing_game"));
    assert_eq!(r.schedule.time_hhmm, "");
    assert!(!r.schedule.enabled);
    assert!(!r.wake_matches);
    assert!(execute(&p, request(Mode::Wake)).is_err());
}

#[test]
fn install_replay_and_explicit_activation() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let first = execute(dir, setup(dir, Mode::Apply)).unwrap();
    assert_eq!(first.changes, ["add:starrail"]);
    assert_eq!(first.enabled_count, 0);
    assert!(first.rollback_available);
    let mut req = setup(dir, Mode::Apply);
    req.enable_schedule = true;
    assert!(execute(dir, req).is_err());
    let replay = execute(dir, setup(dir, Mode::Apply)).unwrap();
    assert!(replay.changes.is_empty());
    assert_eq!(replay.step_count, 1);
    let mut confirm = setup(dir, Mode::Apply);
    confirm.ready.push("starrail".into());
    confirm.enable_schedule = true;
    confirm.allow_elevated = true;
    confirm.time = Some("00:00".into());
    confirm.weekdays = Some(vec![1, 5]);
    let ready = execute(dir, confirm).unwrap();
    assert_eq!(ready.enabled_count, 1);
    assert_eq!(ready.schedule.time_hhmm, "00:00");
    assert!(ready.schedule.enabled && ready.schedule.allow_elevated);
    assert!(ready.warnings.iter().any(|w| w.contains("DailyWake")));
    assert_eq!(ready.schedule.weekdays, [1, 5]);
    assert!(ready.missing_steps.is_empty());
    assert_eq!(
        execute(dir, request(Mode::Rollback)).unwrap().enabled_count,
        0
    );
}

#[test]
fn edited_file_is_not_rolled_back_and_bad_input_is_not_replaced() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let path = dir.join("config.json");
    execute(dir, setup(dir, Mode::Apply)).unwrap();
    let mut raw = read_config(&path).unwrap().0;
    raw["steps"][0]["name"] = json!("edited");
    config::write_json(&path, &raw).unwrap();
    assert!(execute(dir, request(Mode::Rollback)).is_err());
    assert_eq!(raw, read_config(&path).unwrap().0);
    fs::write(&path, b"{invalid").unwrap();
    assert!(execute(dir, setup(dir, Mode::Apply)).is_err());
    assert_eq!(fs::read(&path).unwrap(), b"{invalid");
}

#[test]
fn config_busy_and_duplicates_require_a_choice() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    fixture(dir, "demo/more/m7a.exe");
    let guard = lock(dir).unwrap();
    assert!(execute(dir, setup(dir, Mode::Apply)).is_err());
    drop(guard);
    let report = execute(dir, setup(dir, Mode::Apply)).unwrap();
    assert_eq!(report.step_count, 0);
    assert!(report.items.iter().any(|m| m.state == "choose_tool"));
    let mut req = setup(dir, Mode::Apply);
    req.tools.insert("starrail".into(), dir.join("demo/more"));
    assert_eq!(execute(dir, req).unwrap().step_count, 1);
}

#[test]
fn preserve_manual_steps_secrets_and_future_fields() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let path = dir.join("config.json");
    let mut cfg: Value =
        serde_json::from_str(include_str!("../../../config.example.json")).unwrap();
    cfg["future"] = json!({"a":42});
    cfg["notification"]["webhook_url"] = json!("https://example.test/secret-test");
    cfg["steps"][0]["args"] = json!(["secret-test"]);
    config::write_json(&path, &cfg).unwrap();
    let report = execute(dir, setup(dir, Mode::Apply)).unwrap();
    assert!(report.manual_chain && report.changes.is_empty());
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("secret-test"));
    let mut req = setup(dir, Mode::Apply);
    req.append = true;
    let report = execute(dir, req).unwrap();
    assert_eq!(report.step_count, 3);
    let after = read_config(&path).unwrap().0;
    assert_eq!(after["future"], cfg["future"]);
    assert_eq!(after["notification"], cfg["notification"]);
    assert_eq!(after["steps"][0], cfg["steps"][0]);
}

#[test]
fn repair_only_managed_command_and_require_a_new_trial() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let mut req = setup(dir, Mode::Apply);
    req.ready.push("starrail".into());
    req.allow_elevated = true;
    req.enable_schedule = true;
    req.time = Some("07:00".into());
    req.weekdays = Some(vec![]);
    execute(dir, req).unwrap();
    fs::rename(dir.join("demo/助手 & tools"), dir.join("demo/new")).unwrap();
    let inspect = execute(dir, setup(dir, Mode::Inspect)).unwrap();
    assert_eq!(inspect.missing_steps, [1]);
    let repaired = execute(dir, setup(dir, Mode::Repair)).unwrap();
    assert_eq!(repaired.changes, ["repair:starrail"]);
    assert!(repaired.missing_steps.is_empty());
    assert_eq!(repaired.enabled_count, 0);
}

#[test]
fn all_six_adapters_use_verified_executable_names_and_no_shell() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    for (game, tool) in [
        ("YuanShen.exe", "genshin/BetterGI.exe"),
        ("ZenlessZoneZero.exe", "zzz/OneDragon-RuntimeLauncher.exe"),
        ("StarRail.exe", "starrail/m7a.exe"),
        ("BH3.exe", "bh3/mab.exe"),
        (
            "Wuthering Waves.exe",
            "ww/data/apps/ok-ww/python/python.exe",
        ),
        ("HTGame.exe", "nte/data/apps/ok-nte/working/ok-nte.exe"),
    ] {
        fixture(dir, &format!("demo/{game}"));
        fixture(dir, &format!("demo/{tool}"));
    }
    fixture(dir, "demo/ww/data/apps/ok-ww/working/main.py");
    let report = execute(dir, setup(dir, Mode::Apply)).unwrap();
    assert_eq!(report.step_count, 6);
    assert_eq!(report.enabled_count, 0);
    for item in report.items {
        assert_eq!(
            item.interactive_only,
            matches!(
                item.id.as_str(),
                "genshin" | "starrail" | "ww" | "nte" | "bh3"
            )
        );
        let step = item.step.unwrap();
        if item.interactive_only {
            assert!(trial_allowed(&step), "{}", item.id);
            let mut changed = step.clone();
            changed.args.push("--bad".into());
            assert!(!trial_allowed(&changed));
        }
        assert!(
            step.pre_command.is_none()
                && step.post_command.is_none()
                && step.cleanup_processes.is_empty()
        );
        assert!(Path::new(&step.command).is_file());
        assert_eq!(item.release["sha256"].as_str().unwrap().len(), 64);
    }
}
#[test]
fn rejected_unknown_game_wrong_path_or_invalid_time_causes_no_changes() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let mut req = setup(dir, Mode::Apply);
    req.select.push("abc".into());
    assert!(execute(dir, req).is_err());
    let mut req = setup(dir, Mode::Apply);
    req.tools
        .insert("genshin".into(), dir.join("demo/nonexistent"));
    assert!(execute(dir, req).is_err());
    let mut req = setup(dir, Mode::Apply);
    req.time = Some("90:90".into());
    assert!(execute(dir, req).is_err());
    assert!(!dir.join("config.json").exists());
}

#[test]
fn saved_paths_survive_without_search_roots_and_repair_disables_a_moved_game() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let mut req = setup(dir, Mode::Apply);
    req.ready.push("starrail".into());
    req.allow_elevated = true;
    req.enable_schedule = true;
    req.time = Some("07:00".into());
    req.weekdays = Some(vec![]);
    execute(dir, req).unwrap();
    let check = execute(dir, request(Mode::Inspect)).unwrap();
    assert!(check.items.iter().any(|m| m.state == "enabled"));
    fixture(dir, "demo/other/StarRail.exe");
    fixture(dir, "demo/extra/m7a.exe");
    let check = execute(dir, setup(dir, Mode::Inspect)).unwrap();
    assert!(check.items.iter().any(|m| m.state == "enabled"));
    fs::rename(dir.join("demo/游戏 星铁"), dir.join("moved")).unwrap();
    let broken = execute(dir, request(Mode::Inspect)).unwrap();
    assert_eq!(broken.missing_steps, [1]);
    assert!(broken.items.iter().any(|m| m.state == "broken"));
    let mut fix = request(Mode::Repair);
    fix.games.insert("starrail".into(), dir.join("moved"));
    let fixed = execute(dir, fix).unwrap();
    assert_eq!(fixed.changes, ["repair:starrail"]);
    assert_eq!(fixed.enabled_count, 0);
    assert!(fixed.missing_steps.is_empty());
    let after = execute(dir, request(Mode::Inspect)).unwrap();
    assert!(after.items.iter().any(|m| m.state == "pending"));
}

#[test]
fn user_step_with_catalog_name_is_not_owned() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let mut cfg: Value =
        serde_json::from_str(include_str!("../../../config.example.json")).unwrap();
    cfg["steps"][0]["id"] = json!("cp.starrail");
    let path = dir.join("config.json");
    config::write_json(&path, &cfg).unwrap();
    let r = execute(dir, setup(dir, Mode::Repair)).unwrap();
    assert!(r.manual_chain && r.changes.is_empty());
    assert!(r.items.iter().any(|m| m.state == "existing"));
    assert_eq!(cfg, read_config(&path).unwrap().0);
}

#[test]
fn interactive_template_cannot_be_enabled_by_installer() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    fixture(dir, "demo/YuanShen.exe");
    fixture(dir, "demo/BetterGI.exe");
    let mut req = setup(dir, Mode::Apply);
    req.ready.push("genshin".into());
    assert!(execute(dir, req).is_err());
    assert!(!dir.join("config.json").exists());
}

#[test]
fn failure_hints_are_fixed_text_and_ignore_unrelated_logs() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    execute(dir, setup(dir, Mode::Apply)).unwrap();
    let log = fixture(dir, "logs/failed.step-0.log");
    let content =
        "secret-placeholder 首次使用请先打开图形界面 March7th Launcher，阅读并确认免责声明";
    fs::write(&log, content).unwrap();
    let mut history = json!([{
        "id":"run", "trigger":"single", "started_at":"2026-12-12T01:00:00Z",
        "duration_ms":100, "status":"failed", "succeeded":0, "failed":1,
        "log_file":"secret-placeholder", "steps":[{
            "id":"cp.starrail", "name":"secret-placeholder", "status":"failed", "phase":"main",
            "exit_code":3, "attempts":1, "duration_ms":80, "step_log_path":log, "error":"secret-placeholder"
        }]
    }]);
    let path = dir.join("history.json");
    config::write_json(&path, &history).unwrap();
    let report = execute(dir, request(Mode::Inspect)).unwrap();
    assert_eq!(report.failed_steps, [1]);
    assert_eq!(report.diagnostics[0].reason, "first_run_consent");
    assert!(!serde_json::to_string(&report)
        .unwrap()
        .contains("secret-placeholder"));
    let outside = dir.join("other.log");
    fs::write(&outside, content).unwrap();
    history[0]["steps"][0]["step_log_path"] = json!(outside);
    config::write_json(&path, &history).unwrap();
    let report = execute(dir, request(Mode::Inspect)).unwrap();
    assert_eq!(report.diagnostics[0].reason, "failed");
    history[0]["steps"][0]["status"] = json!("succeeded");
    config::write_json(&path, &history).unwrap();
    assert!(execute(dir, request(Mode::Inspect))
        .unwrap()
        .diagnostics
        .is_empty());
}

#[test]
fn shared_unreal_exe_is_not_a_game_and_missing_scripts_are_detected() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    fixture(dir, "demo/Client-Win64-Shipping.exe");
    let r = execute(dir, setup(dir, Mode::Inspect)).unwrap();
    assert!(r.items.iter().all(|m| m.games.is_empty()));
    let mut cfg: Config =
        serde_json::from_str(include_str!("../../../config.example.json")).unwrap();
    let ps = fixture(dir, "powershell.exe");
    let py = fixture(dir, "python.exe");
    cfg.steps[0].command = ps.to_string_lossy().into_owned();
    cfg.steps[0].args = vec!["-NoProfile".into(), "-File".into(), "folder/run.ps1".into()];
    cfg.steps[1].command = py.to_string_lossy().into_owned();
    cfg.steps[1].args = vec!["-I".into(), "missing.py".into()];
    assert_eq!(missing(&cfg, dir), [1, 2]);
    fixture(dir, "folder/run.ps1");
    fixture(dir, "missing.py");
    assert!(missing(&cfg, dir).is_empty());
}

#[test]
fn schedule_requires_personal_choices_and_keeps_existing_times() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    pair(dir);
    let mut first = setup(dir, Mode::Apply);
    first.ready.push("zzz".into());
    fixture(dir, "demo/ZenlessZoneZero.exe");
    fixture(dir, "demo/OneDragon-Launcher.exe");
    first.time = Some("05:01".into());
    execute(dir, first).unwrap();
    for (time, weekdays) in [(None, Some(vec![])), (Some("08:32".into()), None)] {
        let mut req = request(Mode::Apply);
        req.enable_schedule = true;
        req.time = time;
        req.weekdays = weekdays;
        assert!(execute(dir, req).is_err());
    }
    let old = execute(dir, request(Mode::Inspect)).unwrap();
    assert!(!old.schedule.enabled);
    assert_eq!(old.schedule.time_hhmm, "05:01");
    let mut req = request(Mode::Apply);
    req.time = Some("08:32".into());
    req.weekdays = Some(vec![]);
    req.enable_schedule = true;
    execute(dir, req).unwrap();
    let replay = execute(dir, request(Mode::Apply)).unwrap();
    assert!(replay.schedule.enabled && replay.schedule.weekdays.is_empty());
    assert_eq!(replay.schedule.time_hhmm, "08:32");
}

#[test]
fn legacy_chains_are_recognized_without_rewriting() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let mut cfg: Config =
        serde_json::from_str(include_str!("../../../config.example.json")).unwrap();
    let mut step = cfg.steps.remove(0);
    cfg.steps.clear();
    step.enabled = true;
    for (n, id) in ["zzz", "genshin", "starrail", "ww", "nte", "bh3"]
        .iter()
        .enumerate()
    {
        step.id = format!("{:02}-{id}", n + 3);
        assert_eq!(game_id(&step), Some(*id));
        assert_eq!(interactive(&step), *id != "zzz");
        cfg.steps.push(step.clone());
    }
    let found = catalog::scan(&cfg, &request(Mode::Inspect)).unwrap();
    assert!(found
        .iter()
        .all(|m| m.state == "existing" && m.step_ids.len() == 1));
    assert!(!warnings(&cfg, None, false).is_empty());
    cfg.schedule.allow_elevated = true;
    assert!(catalog::scan(&cfg, &request(Mode::Inspect))
        .unwrap()
        .iter()
        .all(|m| !m.interactive_only));
    step.id = "custom".into();
    step.name = "星铁日常".into();
    assert_eq!(game_id(&step), Some("starrail"));
    step.name = "daily".into();
    for (exe, id) in [
        ("bgi-daily.exe", "genshin"),
        ("ok-ww-daily.exe", "ww"),
        ("ok-nte-daily.exe", "nte"),
        ("mab-watch.exe", "bh3"),
    ] {
        step.command = fixture(dir, exe).to_string_lossy().into_owned();
        step.args = vec!["-u".into(), "missing.py".into()];
        assert_eq!(game_id(&step), Some(id));
        assert!(!script_present(&step, dir));
    }
    fixture(dir, "missing.py");
    assert!(script_present(&step, dir));
}

#[test]
fn march_status_accepts_json_and_text_without_assuming_success() {
    assert_eq!(
        first_run_completed(r#"{"data":{"first_run_completed":false}}"#),
        Some(false)
    );
    assert_eq!(first_run_completed("first_run_completed: True"), Some(true));
    assert_eq!(first_run_completed("unknown"), None);
}

#[test]
fn wake_flag_is_explicit_and_wake_only_mode_updates_schedule() {
    let mut cfg = json!(Config::default());
    let mut req = request(Mode::Apply);
    req.allow_elevated = true;
    assert!(plan(&mut cfg, &req, &[]).is_err());
    req.mode = Mode::Wake;
    assert_eq!(plan(&mut cfg, &req, &[]).unwrap(), ["allow_elevated"]);
    assert!(validated(&cfg).unwrap().schedule.allow_elevated);
}

#[test]
fn maintenance_steps_are_not_games() {
    let mut cfg: Config =
        serde_json::from_str(include_str!("../../../config.example.json")).unwrap();
    let mut step = cfg.steps.remove(0);
    step.name = "检查并更新脚本（ok-ww / ok-nte / 三月七 / 崩3补丁）".into();
    step.command = r"D:\ChainPilot\venv\Scripts\python.exe".into();
    step.args = vec![r"D:\ChainPilot\02_update.py".into()];
    step.id = "02-update".into();
    assert_eq!(game_id(&step), None);
    assert!(!interactive(&step));
    step.id = "helper".into();
    step.args.clear();
    assert_eq!(game_id(&step), None);
    step.name = "三月七".into();
    for script in ["01_cleanup.py", "02_update.py", "99_finish.py"] {
        step.args = vec![script.into()];
        assert_eq!(game_id(&step), None);
    }
    step.args.clear();
    for key in ["prepare", "update", "finish", "cleanup"] {
        step.id = format!("01-{key}");
        assert_eq!(game_id(&step), None);
    }
    for game in ["zzz", "genshin", "starrail", "ww", "nte", "bh3"] {
        step.id = format!("cp.{game}");
        assert_eq!(game_id(&step), Some(game));
    }
}
