use std::{
    env, fs,
    io::{self, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::Duration,
};

const BOOTSTRAP_TOKEN: &str = "beacon-bootstrap-token";

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn cloudpub_token() -> io::Result<String> {
    non_empty_env("CLOUDPUB_TOKEN")
        .or_else(|| non_empty_env("CLO_TOKEN"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Задайте CLOUDPUB_TOKEN в .env или переменных окружения.",
            )
        })
}

fn api_port() -> io::Result<String> {
    let raw = non_empty_env("PORT").unwrap_or_else(|| "28561".into());
    let port = raw.parse::<u16>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "PORT должен быть числом от 1 до 65535.",
        )
    })?;
    if port == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "PORT должен быть числом от 1 до 65535.",
        ));
    }
    Ok(port.to_string())
}

fn ensure_executable(path: &str) -> io::Result<()> {
    if !Path::new(path).is_file() {
        eprintln!("Не найден {path}. Загрузите бинарник в /home/container.");
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{path} is missing"),
        ));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
}

fn absolute_path(path: &Path) -> io::Result<PathBuf> {
    if path.is_absolute() {
        Ok(path.to_owned())
    } else {
        Ok(env::current_dir()?.join(path))
    }
}

fn remove_cloudpub_env(command: &mut Command) {
    command
        .env_remove("CLOUDPUB_TOKEN")
        .env_remove("CLO_TOKEN")
        .env_remove("CLOUDPUB_CONFIG")
        .env_remove("CLOUDPUB_SERVICE_NAME")
        .env_remove("CLOUDPUB_HWID")
        .env_remove("CLOUDPUB_LOG_LEVEL")
        .env_remove("CLOUDPUB_VERBOSE");
}

fn toml_string(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('"');
    for ch in value.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\u{08}' => quoted.push_str("\\b"),
            '\u{0c}' => quoted.push_str("\\f"),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            ch if ch <= '\u{1f}' || ch == '\u{7f}' => {
                quoted.push_str(&format!("\\u{:04X}", ch as u32));
            }
            ch => quoted.push(ch),
        }
    }
    quoted.push('"');
    quoted
}

/// Set a top-level string in CloudPub's TOML config without putting secrets in
/// child process arguments. Other keys (including agent_id) are preserved.
fn set_config_string(config_path: &Path, key: &str, value: &str) -> io::Result<()> {
    let text = fs::read_to_string(config_path)?;
    let replacement = format!("{key} = {}", toml_string(value));
    let mut found = false;
    let mut in_top_level = true;
    let mut lines = Vec::new();

    for line in text.lines() {
        if in_top_level && line.trim_start().starts_with('[') {
            in_top_level = false;
        }
        let is_target = in_top_level
            && line
                .split_once('=')
                .is_some_and(|(candidate, _)| candidate.trim() == key);
        if is_target {
            if !found {
                lines.push(replacement.clone());
                found = true;
            }
            continue;
        }
        lines.push(line.to_owned());
    }
    if !found {
        let insert_at = lines
            .iter()
            .position(|line| line.trim_start().starts_with('['))
            .unwrap_or(lines.len());
        lines.insert(insert_at, replacement);
    }
    while lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    let mut updated = lines.join("\n");
    updated.push('\n');

    write_private(config_path, updated.as_bytes())
}

fn write_private(path: &Path, contents: &[u8]) -> io::Result<()> {
    let tmp_path = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(contents)?;
        file.sync_all()?;
    }
    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    fs::rename(&tmp_path, path)
}

fn read_config_string(config_path: &Path, wanted: &str) -> Option<String> {
    let text = fs::read_to_string(config_path).ok()?;
    for line in text.lines() {
        if line.trim_start().starts_with('[') {
            break;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if key.trim() != wanted {
            continue;
        }
        let value = value.trim();
        let inner = value.strip_prefix('"')?.strip_suffix('"')?;
        if !inner.is_empty() {
            return Some(inner.to_owned());
        }
    }
    None
}

fn persist_hwid(state_dir: &Path, hwid: &str) -> io::Result<()> {
    write_private(
        &state_dir.join("agent-hwid"),
        format!("{hwid}\n").as_bytes(),
    )
}

fn persist_agent_identity(state_dir: &Path, config_path: &Path) -> io::Result<()> {
    if let Some(agent_id) = read_config_string(config_path, "agent_id") {
        write_private(
            &state_dir.join("agent-id"),
            format!("{agent_id}\n").as_bytes(),
        )?;
    }
    Ok(())
}

fn restore_state_value(state_dir: &Path, name: &str) -> Option<String> {
    let value = fs::read_to_string(state_dir.join(name)).ok()?;
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn native_hwid(config_path: &Path, cache_dir: &Path) -> io::Result<String> {
    let mut command = Command::new("./clo");
    prepare_clo_command(&mut command, config_path, cache_dir);
    let output = command
        .arg("get")
        .arg("hwid")
        .stderr(Stdio::inherit())
        .output()?;
    if !output.status.success() {
        return Err(io::Error::other(
            "Не удалось получить HWID из конфигурации CloudPub.",
        ));
    }
    let hwid = String::from_utf8(output.stdout)
        .map_err(|_| io::Error::other("CloudPub вернул HWID не в UTF-8."))?;
    let hwid = hwid.trim();
    if hwid.is_empty() {
        return Err(io::Error::other("CloudPub вернул пустой HWID."));
    }
    Ok(hwid.to_owned())
}

fn stable_hwid(state_dir: &Path, config_path: &Path, cache_dir: &Path) -> io::Result<String> {
    if let Some(configured) = non_empty_env("CLOUDPUB_HWID") {
        persist_hwid(state_dir, &configured)?;
        return Ok(configured);
    }
    // Prefer the identity already stored in clo's config: it is the agent
    // CloudPub knows and the publication's permanent domain is attached to.
    if let Some(existing) = read_config_string(config_path, "hwid") {
        persist_hwid(state_dir, &existing)?;
        return Ok(existing);
    }
    if let Some(existing) = restore_state_value(state_dir, "agent-hwid") {
        return Ok(existing);
    }
    // Ask clo for its native hardware-derived identity and pin it in the
    // config. This preserves an existing agent instead of replacing it with a
    // random value, and keeps the same identity across container rebuilds.
    let hwid = native_hwid(config_path, cache_dir)?;
    persist_hwid(state_dir, &hwid)?;
    Ok(hwid)
}

fn prepare_clo_command(command: &mut Command, config_path: &Path, cache_dir: &Path) {
    command
        .arg("--conf")
        .arg(config_path)
        .env("XDG_CACHE_HOME", cache_dir)
        .env("MALLOC_ARENA_MAX", "2");
    remove_cloudpub_env(command);
}

fn ensure_cloudpub_config(
    config_path: &Path,
    cache_dir: &Path,
    state_dir: &Path,
) -> io::Result<()> {
    if config_path.is_file() {
        persist_agent_identity(state_dir, config_path)?;
        return Ok(());
    }
    // Let the installed clo create its native config schema. The real token is
    // written afterwards by set_config_string, so it never appears in argv.
    let mut command = Command::new("./clo");
    prepare_clo_command(&mut command, config_path, cache_dir);
    command
        .arg("set")
        .arg("token")
        .arg(BOOTSTRAP_TOKEN)
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let status = command.status()?;
    if !status.success() {
        return Err(io::Error::other(
            "Не удалось создать конфигурацию CloudPub через clo set token.",
        ));
    }
    // Restore the agent identity from the persistent state directory before
    // the first connection, so a rebuilt container stays the same agent and
    // keeps the publication's permanent address.
    if let Some(agent_id) = restore_state_value(state_dir, "agent-id") {
        set_config_string(config_path, "agent_id", &agent_id)?;
    }
    persist_agent_identity(state_dir, config_path)
}

fn main() -> io::Result<()> {
    if let Ok(text) = fs::read_to_string(".env") {
        for line in text.lines().map(str::trim) {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((key, value)) = line.split_once('=') {
                let value = value.trim().trim_matches(|c| c == '\'' || c == '"');
                if env::var_os(key.trim()).is_none() {
                    env::set_var(key.trim(), value);
                }
            }
        }
    }

    let token = cloudpub_token()?;
    let port = api_port()?;
    let service_name =
        non_empty_env("CLOUDPUB_SERVICE_NAME").unwrap_or_else(|| "beacon-api".into());
    let config_path = PathBuf::from(
        non_empty_env("CLOUDPUB_CONFIG").unwrap_or_else(|| "./cloudpub/client.toml".into()),
    );

    for path in ["./beacon-api", "./clo"] {
        ensure_executable(path)?;
    }

    // Keep CloudPub's agent_id and token on the persistent server disk so the
    // publication keeps its permanent *.cloudpub.ru address across restarts.
    let state_dir = config_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(state_dir)?;
    let _ = fs::set_permissions(state_dir, fs::Permissions::from_mode(0o700));
    let cache_dir = absolute_path(&state_dir.join("cache"))?;
    fs::create_dir_all(&cache_dir)?;

    ensure_cloudpub_config(&config_path, &cache_dir, state_dir)?;
    set_config_string(&config_path, "token", &token)?;
    let hwid = stable_hwid(state_dir, &config_path, &cache_dir)?;
    set_config_string(&config_path, "hwid", &hwid)?;

    // The API never needs the CloudPub token.
    let mut api_command = Command::new("./beacon-api");
    remove_cloudpub_env(&mut api_command);
    api_command
        // Keep glibc arenas bounded in the 400 MB container.
        .env("MALLOC_ARENA_MAX", "2")
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut api = api_command.spawn()?;

    let log_level = non_empty_env("CLOUDPUB_LOG_LEVEL").unwrap_or_else(|| "warn".into());
    let verbose = non_empty_env("CLOUDPUB_VERBOSE")
        .is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"));
    let local_address = format!("127.0.0.1:{port}");
    let mut tunnel_command = Command::new("./clo");
    prepare_clo_command(&mut tunnel_command, &config_path, &cache_dir);
    tunnel_command.arg("--log-level").arg(&log_level);
    if verbose {
        tunnel_command.arg("--verbose");
    }
    tunnel_command
        .arg("publish")
        .arg("http")
        .arg(&local_address)
        .arg("--name")
        .arg(&service_name)
        // Limit worker threads/arenas for the 400 MB container.
        .env("TOKIO_WORKER_THREADS", "2")
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut tunnel = match tunnel_command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = api.kill();
            let _ = api.wait();
            return Err(error);
        }
    };

    loop {
        if api.try_wait()?.is_some() || tunnel.try_wait()?.is_some() {
            let _ = api.kill();
            let _ = tunnel.kill();
            let _ = api.wait();
            let _ = tunnel.wait();
            return Err(io::Error::other("Child exited; restart container"));
        }
        thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        non_empty_env, persist_agent_identity, persist_hwid, read_config_string, set_config_string,
        stable_hwid, toml_string,
    };
    use std::{fs, time::SystemTime};

    fn temp_config(name: &str) -> std::path::PathBuf {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("beacon-launcher-{name}-{unique}.toml"))
    }

    #[test]
    fn missing_env_is_none() {
        assert_eq!(non_empty_env("BEACON_TEST_DEFINITELY_MISSING"), None);
    }

    #[test]
    fn toml_strings_are_escaped() {
        assert_eq!(toml_string("plain-token_123"), "\"plain-token_123\"");
        assert_eq!(toml_string("a\\b\"c\nd"), "\"a\\\\b\\\"c\\nd\"");
    }

    #[test]
    fn token_is_updated_without_touching_agent_id() {
        let path = temp_config("token");
        fs::write(
            &path,
            "agent_id = \"agent-1\"\nserver = \"https://cloudpub.ru/\"\ntoken = \"old\"\n\n[transport]\ntype = \"websocket\"\n",
        )
        .unwrap();
        set_config_string(&path, "token", "new-secret").unwrap();
        let updated = fs::read_to_string(&path).unwrap();
        assert!(updated.contains("agent_id = \"agent-1\""));
        assert!(updated.contains("token = \"new-secret\""));
        assert!(!updated.contains("token = \"old\""));
        assert!(updated.find("token = ").unwrap() < updated.find("[transport]").unwrap());
        let _ = fs::remove_file(path);
    }

    #[test]
    fn missing_token_is_inserted_before_tables() {
        let path = temp_config("insert");
        fs::write(
            &path,
            "agent_id = \"agent-1\"\n\n[transport]\ntype = \"websocket\"\n",
        )
        .unwrap();
        set_config_string(&path, "token", "secret").unwrap();
        let updated = fs::read_to_string(&path).unwrap();
        assert!(updated.contains("token = \"secret\"\n[transport]"));
        assert!(updated.starts_with("agent_id = \"agent-1\"\n\ntoken = \"secret\""));
        let _ = fs::remove_file(path);
    }

    #[test]
    fn config_hwid_is_read_from_top_level_only() {
        let path = temp_config("hwid");
        fs::write(
            &path,
            "agent_id = \"agent-1\"\nhwid = \"beacon-hwid-1\"\n\n[transport]\nhwid = \"wrong\"\n",
        )
        .unwrap();
        assert_eq!(
            read_config_string(&path, "hwid").as_deref(),
            Some("beacon-hwid-1")
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn agent_id_is_backed_up_before_config_can_be_lost() {
        let dir = std::env::temp_dir().join(format!(
            "beacon-launcher-agent-{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let config = dir.join("client.toml");
        fs::write(&config, "agent_id = \"agent-1\"\nhwid = \"hwid-1\"\n").unwrap();
        persist_agent_identity(&dir, &config).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("agent-id")).unwrap().trim(),
            "agent-1"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stable_hwid_prefers_persistent_backup() {
        let dir = std::env::temp_dir().join(format!(
            "beacon-launcher-hwid-backup-{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let config = dir.join("client.toml");
        fs::write(&config, "agent_id = \"agent-1\"\n").unwrap();
        persist_hwid(&dir, "backup-hwid").unwrap();
        assert_eq!(
            stable_hwid(&dir, &config, &dir.join("cache")).unwrap(),
            "backup-hwid"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stable_hwid_reuses_config_identity() {
        let dir = std::env::temp_dir().join(format!(
            "beacon-launcher-hwid-{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let config = dir.join("client.toml");
        fs::write(&config, "agent_id = \"agent-1\"\nhwid = \"saved-hwid\"\n").unwrap();
        assert_eq!(
            stable_hwid(&dir, &config, &dir.join("cache")).unwrap(),
            "saved-hwid"
        );
        assert_eq!(
            fs::read_to_string(dir.join("agent-hwid")).unwrap().trim(),
            "saved-hwid"
        );
        let _ = fs::remove_dir_all(dir);
    }
}
