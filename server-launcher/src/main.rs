use std::{
    env, fs, io,
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
    thread,
    time::Duration,
};

fn required_env(name: &str) -> io::Result<String> {
    env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.trim().to_owned())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Задайте {name} в .env или переменных окружения."),
            )
        })
}

fn valid_subdomain_label(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

#[cfg(test)]
mod tests {
    use super::valid_subdomain_label;

    #[test]
    fn accepts_tuna_subdomain_label() {
        assert!(valid_subdomain_label("brave-otter-4821"));
        assert!(valid_subdomain_label("api1"));
    }

    #[test]
    fn rejects_full_domain_and_invalid_labels() {
        for value in ["", ".", "-starts-with-hyphen", "ends-with-hyphen-", "name.example.test"] {
            assert!(!valid_subdomain_label(value));
        }
    }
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

    // Use the current headless-server API-key flow; do not put the key in CLI args.
    let tuna_api_key = required_env("TUNA_API_KEY")?;
    let subdomain = required_env("TUNA_SUBDOMAIN")?;
    if !valid_subdomain_label(&subdomain) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "TUNA_SUBDOMAIN должен быть только меткой поддомена, без полного hostname или доменной зоны.",
        ));
    }

    let api_port = env::var("PORT").unwrap_or_else(|_| "28561".into());
    let parsed_port = api_port.parse::<u16>().map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "PORT должен быть числом от 1 до 65535.",
        )
    })?;
    if parsed_port == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "PORT должен быть числом от 1 до 65535.",
        ));
    }

    for path in ["./beacon-api", "./tuna"] {
        if let Err(error) = fs::File::open(path) {
            eprintln!("Не удалось открыть {path}: {error}. Загрузите бинарник в /home/container.");
            return Err(error);
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }

    // Tuna's API key is only needed by the tunnel process, never by the Rust API.
    let mut api_command = Command::new("./beacon-api");
    api_command
        .env_remove("TUNA_API_KEY")
        .env_remove("TUNA_TOKEN")
        .env_remove("TUNA_SUBDOMAIN")
        .env_remove("TUNA_INSPECT")
        .env_remove("TUNA_TUI")
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    let mut api = api_command.spawn()?;

    let subdomain_flag = format!("--subdomain={subdomain}");
    let mut tunnel_command = Command::new("./tuna");
    tunnel_command
        .arg("http")
        .arg(&api_port)
        .arg(&subdomain_flag)
        .arg("--inspect=false")
        .arg("--cors")
        .env("TUNA_API_KEY", tuna_api_key)
        .env("TUNA_SUBDOMAIN", &subdomain)
        .env("TUNA_TUI", "0")
        .env_remove("TUNA_TOKEN")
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
