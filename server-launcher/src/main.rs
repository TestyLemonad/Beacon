use std::{
    arch::asm,
    collections::HashSet,
    env, fs,
    io::{self, Write},
    os::unix::{
        fs::PermissionsExt,
        io::{AsRawFd, FromRawFd, OwnedFd},
        process::CommandExt,
    },
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    ptr, thread,
    time::Duration,
};

const BOOTSTRAP_TOKEN: &str = "beacon-bootstrap-token";

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn env_flag(name: &str) -> bool {
    non_empty_env(name).is_some_and(|value| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
}

/// Аварийный режим: запускать бинарники без изоляции Landlock, если ядро её
/// не поддерживает. По умолчанию изоляция обязательна.
fn allow_unisolated() -> bool {
    env_flag("LAUNCHER_ALLOW_UNSAFE")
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

fn load_dotenv() {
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
}

fn ensure_executable(path: &Path) -> io::Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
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

// ---------------------------------------------------------------------------
// Изоляция Landlock через прямые syscalls (без внешних зависимостей).
//
// Каждый бинарник запускается со своей папкой как рабочей директорией и
// правилом Landlock: полный доступ только к своей папке, чтение системных
// путей (/lib, /etc, /proc, ...) и /dev. Корень и соседние папки недоступны.
// ---------------------------------------------------------------------------

#[cfg(target_arch = "x86_64")]
const SYS_PRCTL: i64 = 157;
#[cfg(target_arch = "aarch64")]
const SYS_PRCTL: i64 = 167;
const SYS_LANDLOCK_CREATE_RULESET: i64 = 444;
const SYS_LANDLOCK_ADD_RULE: i64 = 445;
const SYS_LANDLOCK_RESTRICT_SELF: i64 = 446;

const PR_SET_NO_NEW_PRIVS: i64 = 38;
const LANDLOCK_RULE_PATH_BENEATH: i64 = 1;

const FS_EXECUTE: u64 = 1 << 0;
const FS_WRITE_FILE: u64 = 1 << 1;
const FS_READ_FILE: u64 = 1 << 2;
const FS_READ_DIR: u64 = 1 << 3;
const FS_REMOVE_DIR: u64 = 1 << 4;
const FS_REMOVE_FILE: u64 = 1 << 5;
const FS_MAKE_CHAR: u64 = 1 << 6;
const FS_MAKE_DIR: u64 = 1 << 7;
const FS_MAKE_REG: u64 = 1 << 8;
const FS_MAKE_SOCK: u64 = 1 << 9;
const FS_MAKE_FIFO: u64 = 1 << 10;
const FS_MAKE_BLOCK: u64 = 1 << 11;
const FS_MAKE_SYM: u64 = 1 << 12;
const FS_REFER: u64 = 1 << 13;
const FS_TRUNCATE: u64 = 1 << 14;
const FS_IOCTL: u64 = 1 << 15;
const FS_ABI_V1: u64 = FS_EXECUTE
    | FS_WRITE_FILE
    | FS_READ_FILE
    | FS_READ_DIR
    | FS_REMOVE_DIR
    | FS_REMOVE_FILE
    | FS_MAKE_CHAR
    | FS_MAKE_DIR
    | FS_MAKE_REG
    | FS_MAKE_SOCK
    | FS_MAKE_FIFO
    | FS_MAKE_BLOCK
    | FS_MAKE_SYM;
const FS_ABI_V2: u64 = FS_ABI_V1 | FS_REFER;
const FS_ABI_V3: u64 = FS_ABI_V2 | FS_TRUNCATE;
const FS_ABI_V5: u64 = FS_ABI_V3 | FS_IOCTL;

#[repr(C)]
struct LandlockRulesetAttr {
    handled_access_fs: u64,
}

#[repr(C, packed)]
struct LandlockPathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

#[cfg(target_arch = "x86_64")]
unsafe fn raw_syscall(nr: i64, a1: i64, a2: i64, a3: i64, a4: i64) -> i64 {
    let ret: i64;
    asm!(
        "syscall",
        inlateout("rax") nr => ret,
        in("rdi") a1,
        in("rsi") a2,
        in("rdx") a3,
        in("r10") a4,
        // prctl(PR_SET_NO_NEW_PRIVS) requires its fifth argument to be zero.
        in("r8") 0_i64,
        lateout("rcx") _,
        lateout("r11") _,
        options(nostack)
    );
    ret
}

#[cfg(target_arch = "aarch64")]
unsafe fn raw_syscall(nr: i64, a1: i64, a2: i64, a3: i64, a4: i64) -> i64 {
    let ret: i64;
    asm!(
        "svc 0",
        inout("x0") a1 => ret,
        in("x8") nr,
        in("x1") a2,
        in("x2") a3,
        in("x3") a4,
        // prctl(PR_SET_NO_NEW_PRIVS) requires its fifth argument to be zero.
        in("x4") 0_i64,
        options(nostack)
    );
    ret
}

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
compile_error!("server-launcher поддерживает только x86_64 и aarch64 (прямые syscalls для Landlock)");

fn check_syscall(ret: i64) -> io::Result<i64> {
    if ret < 0 {
        Err(io::Error::from_raw_os_error((-ret) as i32))
    } else {
        Ok(ret)
    }
}

fn set_no_new_privs() -> io::Result<()> {
    check_syscall(unsafe { raw_syscall(SYS_PRCTL, PR_SET_NO_NEW_PRIVS, 1, 0, 0) })?;
    Ok(())
}

fn restrict_self(ruleset_fd: i32) -> io::Result<()> {
    check_syscall(unsafe {
        raw_syscall(SYS_LANDLOCK_RESTRICT_SELF, ruleset_fd as i64, 0, 0, 0)
    })?;
    Ok(())
}

fn add_path_rule(ruleset_fd: i32, path: &Path, access: u64) -> io::Result<()> {
    let file = fs::File::open(path)?;
    let attr = LandlockPathBeneathAttr {
        allowed_access: access,
        parent_fd: file.as_raw_fd(),
    };
    check_syscall(unsafe {
        raw_syscall(
            SYS_LANDLOCK_ADD_RULE,
            ruleset_fd as i64,
            LANDLOCK_RULE_PATH_BENEATH,
            ptr::addr_of!(attr) as usize as i64,
            0,
        )
    })?;
    Ok(())
}

fn try_create_ruleset(handled_access_fs: u64) -> io::Result<OwnedFd> {
    let attr = LandlockRulesetAttr { handled_access_fs };
    let ret = unsafe {
        raw_syscall(
            SYS_LANDLOCK_CREATE_RULESET,
            ptr::addr_of!(attr) as usize as i64,
            std::mem::size_of::<LandlockRulesetAttr>() as i64,
            0,
            0,
        )
    };
    let raw_fd = check_syscall(ret)? as i32;
    Ok(unsafe { OwnedFd::from_raw_fd(raw_fd) })
}

/// Создаёт набор правил Landlock для папки бинарника. Возвращает fd набора
/// правил; ограничение применяется в дочернем процессе через restrict_self.
fn create_ruleset(folder: &Path) -> io::Result<OwnedFd> {
    // handled_access_fs — список прав, запрещённых по умолчанию. Пробуем от
    // самого свежего ABI (v5) к исходному ABI v1, чтобы работать на любом ядре
    // Linux 5.13+ с поддержкой Landlock.
    let mut last_error = None;
    let mut created = None;
    for mask in [FS_ABI_V5, FS_ABI_V3, FS_ABI_V2, FS_ABI_V1] {
        match try_create_ruleset(mask) {
            Ok(fd) => {
                created = Some((fd, mask));
                break;
            }
            Err(err) => last_error = Some(err),
        }
    }
    let (ruleset_fd, all_access) = match created {
        Some(pair) => pair,
        None => return Err(last_error.unwrap()),
    };
    let raw_fd = ruleset_fd.as_raw_fd();
    // Своя папка: полный доступ (чтение, запись, исполнение).
    add_path_rule(raw_fd, folder, all_access)?;
    // Системные пути: только чтение и исполнение (загрузчик, библиотеки,
    // корневые TLS-сертификаты в /usr/share/ca-certificates, /etc).
    const READ_ONLY: u64 = FS_READ_FILE | FS_READ_DIR | FS_EXECUTE;
    for path in [
        "/usr",
        "/lib",
        "/lib64",
        "/bin",
        "/sbin",
        "/etc",
        "/proc",
        "/sys",
        "/run/systemd/resolve",
    ] {
        // Несуществующие пути просто пропускаются.
        let _ = add_path_rule(raw_fd, Path::new(path), READ_ONLY);
    }
    // /dev: чтение, запись и ioctl на символьных устройствах (null, urandom, zero).
    let _ = add_path_rule(
        raw_fd,
        Path::new("/dev"),
        (FS_READ_FILE | FS_READ_DIR | FS_WRITE_FILE | FS_IOCTL) & all_access,
    );
    Ok(ruleset_fd)
}

/// Команда для бинарника: рабочая директория — его папка, временные файлы —
/// туда же, секреты CloudPub из окружения убраны, процесс изолирован Landlock.
fn isolated_command(binary: &Path, folder: &Path) -> io::Result<Command> {
    let mut command = Command::new(binary);
    command
        .current_dir(folder)
        .env("TMPDIR", folder)
        // Keep glibc arenas bounded in the 400 MB container.
        .env("MALLOC_ARENA_MAX", "2");
    remove_cloudpub_env(&mut command);
    match create_ruleset(folder) {
        Ok(ruleset_fd) => {
            // SAFETY: в pre_exec выполняются только async-signal-safe syscalls
            // prctl(PR_SET_NO_NEW_PRIVS) и landlock_restrict_self без аллокаций.
            unsafe {
                command.pre_exec(move || {
                    set_no_new_privs()?;
                    restrict_self(ruleset_fd.as_raw_fd())
                });
            }
        }
        Err(error) => {
            if allow_unisolated() {
                eprintln!(
                    "ВНИМАНИЕ: изоляция Landlock недоступна ({error}); запуск без изоляции разрешён LAUNCHER_ALLOW_UNSAFE=1."
                );
            } else {
                return Err(io::Error::other(format!(
                    "Landlock недоступен ({error}); запуск без изоляции запрещён. \
                     Для аварийного запуска задайте LAUNCHER_ALLOW_UNSAFE=1."
                )));
            }
        }
    }
    Ok(command)
}

fn prepare_clo_command(command: &mut Command, config_path: &Path, cache_dir: &Path) {
    command
        .arg("--conf")
        .arg(config_path)
        .env("XDG_CACHE_HOME", cache_dir);
}

fn native_hwid(
    clo_bin: &Path,
    folder: &Path,
    config_path: &Path,
    cache_dir: &Path,
) -> io::Result<String> {
    let mut command = isolated_command(clo_bin, folder)?;
    prepare_clo_command(&mut command, config_path, cache_dir);
    command
        .arg("get")
        .arg("hwid")
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    let output = command.output()?;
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

fn stable_hwid(
    clo_bin: &Path,
    folder: &Path,
    state_dir: &Path,
    config_path: &Path,
    cache_dir: &Path,
) -> io::Result<String> {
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
    let hwid = native_hwid(clo_bin, folder, config_path, cache_dir)?;
    persist_hwid(state_dir, &hwid)?;
    Ok(hwid)
}

fn ensure_cloudpub_config(
    clo_bin: &Path,
    folder: &Path,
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
    let mut command = isolated_command(clo_bin, folder)?;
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

/// Пути состояния CloudPub внутри папки бинарника `clo`:
/// (конфиг, кеш, каталог состояния с резервными копиями идентичности).
fn cloudpub_paths(folder: &Path) -> (PathBuf, PathBuf, PathBuf) {
    let state_dir = folder.join("cloudpub");
    let cache_dir = state_dir.join("cache");
    let config_path = state_dir.join("client.toml");
    (config_path, cache_dir, state_dir)
}

fn prepare_cloudpub(bin: &ResolvedBinary, token: &str) -> io::Result<()> {
    let (config_path, cache_dir, state_dir) = cloudpub_paths(&bin.folder);
    fs::create_dir_all(&state_dir)?;
    let _ = fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700));
    fs::create_dir_all(&cache_dir)?;

    ensure_cloudpub_config(&bin.binary, &bin.folder, &config_path, &cache_dir, &state_dir)?;
    set_config_string(&config_path, "token", token)?;
    let hwid = stable_hwid(
        &bin.binary,
        &bin.folder,
        &state_dir,
        &config_path,
        &cache_dir,
    )?;
    set_config_string(&config_path, "hwid", &hwid)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// bins.txt: по одной записи на строку — папка (folder, folder/subfolder)
// или явный путь к бинарнику (folder/bin). Строки с # и пустые пропускаются.
// ---------------------------------------------------------------------------

struct ResolvedBinary {
    binary: PathBuf,
    folder: PathBuf,
    name: String,
}

impl ResolvedBinary {
    fn is_clo(&self) -> bool {
        self.name == "clo"
    }
}

fn parse_bins_txt(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(str::to_owned)
        .collect()
}

fn validate_entry(entry: &str) -> Result<PathBuf, String> {
    let relative = Path::new(entry);
    if relative.as_os_str().is_empty() {
        return Err("пустой путь".into());
    }
    if relative.is_absolute() {
        return Err("путь должен быть относительным".into());
    }
    if relative
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("путь не должен содержать ..".into());
    }
    Ok(relative.to_path_buf())
}

fn is_executable(path: &Path) -> bool {
    fs::metadata(path)
        .map(|metadata| metadata.permissions().mode() & 0o111 != 0)
        .unwrap_or(false)
}

fn find_binaries(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut found = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            continue;
        }
        let path = entry.path();
        if is_executable(&path) {
            found.push(path);
        }
    }
    Ok(found)
}

fn make_resolved(binary: PathBuf, folder: PathBuf) -> ResolvedBinary {
    let name = binary
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    ResolvedBinary {
        binary,
        folder,
        name,
    }
}

/// Разрешает запись bins.txt в бинарник. Запись может указывать на папку
/// (тогда внутри должен быть ровно один исполняемый файл) или на сам файл.
fn resolve_entry(root: &Path, entry: &str) -> Result<ResolvedBinary, String> {
    let relative = validate_entry(entry)?;
    let canonical = root
        .join(&relative)
        .canonicalize()
        .map_err(|_| "путь не существует".to_string())?;
    if !canonical.starts_with(root) {
        return Err("путь выходит за пределы корня".into());
    }
    let metadata = canonical.metadata().map_err(|error| error.to_string())?;
    if metadata.is_file() {
        if !is_executable(&canonical) {
            return Err("файл не является исполняемым".into());
        }
        let folder = canonical
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| root.to_path_buf());
        Ok(make_resolved(canonical, folder))
    } else if metadata.is_dir() {
        let candidates = find_binaries(&canonical).map_err(|error| error.to_string())?;
        match candidates.len() {
            1 => {
                let binary = candidates.into_iter().next().unwrap();
                Ok(make_resolved(binary, canonical))
            }
            0 => Err("в папке нет исполняемых файлов".into()),
            _ => Err("в папке несколько бинарников; укажите путь folder/bin".into()),
        }
    } else {
        Err("путь не является файлом и не является папкой".into())
    }
}

fn spawn_binary(
    bin: &ResolvedBinary,
    port: &str,
    service_name: &str,
    log_level: &str,
    verbose: bool,
) -> io::Result<Child> {
    let mut command = isolated_command(&bin.binary, &bin.folder)?;
    command
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if bin.is_clo() {
        let (config_path, cache_dir, _) = cloudpub_paths(&bin.folder);
        prepare_clo_command(&mut command, &config_path, &cache_dir);
        command.arg("--log-level").arg(log_level);
        if verbose {
            command.arg("--verbose");
        }
        command
            .arg("publish")
            .arg("http")
            .arg(format!("127.0.0.1:{port}"))
            .arg("--name")
            .arg(service_name)
            // Limit worker threads/arenas for the 400 MB container.
            .env("TOKIO_WORKER_THREADS", "2");
    }
    command.spawn()
}

fn main() -> io::Result<()> {
    load_dotenv();

    let root = env::current_dir()?.canonicalize()?;
    let bins_text = fs::read_to_string(root.join("bins.txt")).map_err(|_| {
        io::Error::other(format!(
            "Не найден bins.txt в {}. Создайте файл со списком папок (по одной на строку).",
            root.display()
        ))
    })?;
    let entries = parse_bins_txt(&bins_text);

    let mut binaries: Vec<ResolvedBinary> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for entry in &entries {
        match resolve_entry(&root, entry) {
            Ok(resolved) => {
                if seen.insert(resolved.binary.clone()) {
                    binaries.push(resolved);
                } else {
                    eprintln!("Пропущена дублирующаяся запись bins.txt: {entry}");
                }
            }
            Err(reason) => eprintln!("Пропущена запись bins.txt {entry:?}: {reason}"),
        }
    }
    if binaries.is_empty() {
        return Err(io::Error::other(
            "В bins.txt нет ни одной записи, по которой можно запустить бинарник.",
        ));
    }

    let has_clo = binaries.iter().any(ResolvedBinary::is_clo);
    let token = if has_clo {
        Some(cloudpub_token()?)
    } else {
        None
    };
    let port = if has_clo { api_port()? } else { String::new() };
    let service_name =
        non_empty_env("CLOUDPUB_SERVICE_NAME").unwrap_or_else(|| "beacon-api".into());
    let log_level = non_empty_env("CLOUDPUB_LOG_LEVEL").unwrap_or_else(|| "warn".into());
    let verbose = env_flag("CLOUDPUB_VERBOSE");

    for bin in &binaries {
        ensure_executable(&bin.binary)?;
        if bin.is_clo() {
            if let Some(token) = token.as_deref() {
                prepare_cloudpub(bin, token)?;
            }
        }
    }

    let mut children: Vec<(String, Child)> = Vec::new();
    for bin in &binaries {
        match spawn_binary(bin, &port, &service_name, &log_level, verbose) {
            Ok(child) => {
                eprintln!("Запущен {} ({})", bin.name, bin.binary.display());
                children.push((bin.name.clone(), child));
            }
            Err(error) => eprintln!("Не удалось запустить {}: {error}", bin.binary.display()),
        }
    }
    if children.is_empty() {
        return Err(io::Error::other(
            "Не удалось запустить ни одного бинарника.",
        ));
    }

    loop {
        let mut exited: Option<String> = None;
        for (name, child) in &mut children {
            if child.try_wait()?.is_some() {
                exited = Some(name.clone());
                break;
            }
        }
        if let Some(name) = exited {
            eprintln!("Процесс {name} завершился; останавливаю остальные.");
            for (_, child) in &mut children {
                let _ = child.kill();
            }
            for (_, child) in &mut children {
                let _ = child.wait();
            }
            return Err(io::Error::other("Child exited; restart container"));
        }
        thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        create_ruleset, isolated_command, non_empty_env, parse_bins_txt, persist_agent_identity,
        persist_hwid, read_config_string, resolve_entry, set_config_string, stable_hwid,
        toml_string, validate_entry,
    };
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        path::{Path, PathBuf},
        time::SystemTime,
    };

    fn temp_config(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("beacon-launcher-{name}-{unique}.toml"))
    }

    fn temp_root(name: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("beacon-launcher-{name}-{unique}"));
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn make_executable(path: &Path) {
        fs::write(path, b"#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn no_new_privs_is_set_in_child_thread() {
        // Keep the irreversible setting confined to a short-lived thread.
        std::thread::spawn(|| {
            super::set_no_new_privs().expect("PR_SET_NO_NEW_PRIVS failed");
            const PR_GET_NO_NEW_PRIVS: i64 = 39;
            let result = unsafe { super::raw_syscall(super::SYS_PRCTL, PR_GET_NO_NEW_PRIVS, 0, 0, 0) };
            assert_eq!(super::check_syscall(result).unwrap(), 1);
        })
        .join()
        .unwrap();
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
        let dir = temp_root("agent");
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
        let dir = temp_root("hwid-backup");
        let config = dir.join("client.toml");
        fs::write(&config, "agent_id = \"agent-1\"\n").unwrap();
        persist_hwid(&dir, "backup-hwid").unwrap();
        assert_eq!(
            stable_hwid(&dir.join("clo"), &dir, &dir, &config, &dir.join("cache")).unwrap(),
            "backup-hwid"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn stable_hwid_reuses_config_identity() {
        let dir = temp_root("hwid");
        let config = dir.join("client.toml");
        fs::write(&config, "agent_id = \"agent-1\"\nhwid = \"saved-hwid\"\n").unwrap();
        assert_eq!(
            stable_hwid(&dir.join("clo"), &dir, &dir, &config, &dir.join("cache")).unwrap(),
            "saved-hwid"
        );
        assert_eq!(
            fs::read_to_string(dir.join("agent-hwid")).unwrap().trim(),
            "saved-hwid"
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn bins_txt_skips_comments_and_blank_lines() {
        let entries = parse_bins_txt("api\n# comment\n\n  tunnel  \n   \napi/sub\n");
        assert_eq!(entries, vec!["api", "tunnel", "api/sub"]);
    }

    #[test]
    fn entry_paths_must_be_relative_without_parent_refs() {
        assert!(validate_entry("api").is_ok());
        assert!(validate_entry("api/sub/deep").is_ok());
        assert!(validate_entry("/etc/passwd").is_err());
        assert!(validate_entry("../secret").is_err());
        assert!(validate_entry("api/../secret").is_err());
        assert!(validate_entry("").is_err());
    }

    #[test]
    fn folder_with_single_binary_resolves() {
        let root = temp_root("resolve-single");
        let api = root.join("api");
        fs::create_dir_all(&api).unwrap();
        make_executable(&api.join("beacon-api"));
        let resolved = resolve_entry(&root, "api").unwrap();
        assert_eq!(resolved.binary, api.join("beacon-api"));
        assert_eq!(resolved.folder, api);
        assert_eq!(resolved.name, "beacon-api");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn explicit_file_entry_resolves() {
        let root = temp_root("resolve-file");
        let tunnel = root.join("tunnel");
        fs::create_dir_all(&tunnel).unwrap();
        make_executable(&tunnel.join("clo"));
        make_executable(&tunnel.join("other"));
        let resolved = resolve_entry(&root, "tunnel/clo").unwrap();
        assert_eq!(resolved.binary, tunnel.join("clo"));
        assert_eq!(resolved.folder, tunnel);
        assert!(resolved.is_clo());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn folder_with_multiple_binaries_is_rejected() {
        let root = temp_root("resolve-multi");
        let multi = root.join("multi");
        fs::create_dir_all(&multi).unwrap();
        make_executable(&multi.join("a"));
        make_executable(&multi.join("b"));
        assert!(resolve_entry(&root, "multi").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn folder_without_binaries_is_rejected() {
        let root = temp_root("resolve-empty");
        let empty = root.join("empty");
        fs::create_dir_all(&empty).unwrap();
        fs::write(empty.join("data.txt"), b"hello").unwrap();
        assert!(resolve_entry(&root, "empty").is_err());
        assert!(resolve_entry(&root, "missing").is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn isolated_command_blocks_sibling_and_root_access() {
        let root = temp_root("landlock");
        let app = root.join("app");
        let sibling = root.join("sibling");
        fs::create_dir_all(&app).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        let own_file = app.join("own.txt");
        let secret_file = sibling.join("secret.txt");
        let root_file = root.join("bins.txt");
        fs::write(&own_file, b"allowed\n").unwrap();
        fs::write(&secret_file, b"forbidden\n").unwrap();
        fs::write(&root_file, b"app\n").unwrap();

        if let Err(err) = create_ruleset(&app) {
            if matches!(err.raw_os_error(), Some(38 | 95)) {
                let _ = fs::remove_dir_all(root);
                return;
            }
            panic!("неожиданная ошибка create_ruleset: {err}");
        }

        let script = app.join("check.sh");
        let written_file = app.join("written.txt");
        fs::write(
            &script,
            format!(
                "#!/bin/sh\nset -e\ncat {} >/dev/null\nprintf ok > {}\nif cat {} >/dev/null 2>&1; then exit 10; fi\nif cat {} >/dev/null 2>&1; then exit 11; fi\n",
                own_file.display(),
                written_file.display(),
                secret_file.display(),
                root_file.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let status = isolated_command(&script, &app).unwrap().status().unwrap();
        assert!(status.success(), "isolated script failed: {status}");
        assert_eq!(fs::read_to_string(&written_file).unwrap(), "ok");
        let _ = fs::remove_dir_all(root);
    }
}
