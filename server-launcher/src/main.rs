use std::{env, fs, io, os::unix::fs::PermissionsExt, process::{Command, Stdio}, thread, time::Duration};
fn main() -> io::Result<()> {
    if let Ok(text) = fs::read_to_string(".env") {
        for line in text.lines().map(str::trim) {
            if line.is_empty() || line.starts_with('#') { continue; }
            if let Some((key, value)) = line.split_once('=') {
                let value = value.trim().trim_matches(|c| c == '\'' || c == '"');
                if env::var_os(key.trim()).is_none() { env::set_var(key.trim(), value); }
            }
        }
    }
    for path in ["./config.yml", "./tunnel-credentials.json"] {
        if let Err(e) = fs::File::open(path) {
            eprintln!("Не удалось открыть {path}: {e}. Загрузите файл в /home/container перед запуском.");
            return Err(e); }
    }
    for path in ["./beacon-api", "./cloudflared"] {
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    }
    let mut api = Command::new("./beacon-api").stdout(Stdio::inherit()).stderr(Stdio::inherit()).spawn()?;
    let tunnel = Command::new("./cloudflared").args(["tunnel", "--no-autoupdate", "--config", "./config.yml", "run"])
        .stdout(Stdio::inherit()).stderr(Stdio::inherit()).spawn();
    let mut tunnel = match tunnel {
        Ok(child) => child,
        Err(e) => { let _ = api.kill(); let _ = api.wait(); return Err(e); }
    };
    loop {
        if api.try_wait()?.is_some() || tunnel.try_wait()?.is_some() {
            let _ = api.kill(); let _ = tunnel.kill();
            let _ = api.wait(); let _ = tunnel.wait();
            return Err(io::Error::other("Child exited; restart container"));
        }
        thread::sleep(Duration::from_secs(1));
    }
}
