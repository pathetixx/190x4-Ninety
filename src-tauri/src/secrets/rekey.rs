//! A prepared generation is invisible until the manifest is durably published.
//! After publication every reader must finish the same generation or fail closed.
use super::{PreparedSecret, PORTABLE_SECRET_FILES};
use blake2::{Blake2s256, Digest};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const STAGE: &str = ".ninety-rekey-v1";
const READY: &str = "ready.json";
const PREPARING: &str = "preparing.json";
const MAX_FILES: usize = 256;
type Manifest = Vec<(String, [u8; 32])>;

fn io(error: std::io::Error) -> String {
    format!("portable storage transaction: {error}")
}

fn regular(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err("unexpected portable storage file type".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io(error)),
    }
}

fn known(name: &str) -> bool {
    PORTABLE_SECRET_FILES
        .iter()
        .any(|entry| entry.strip_prefix("config/") == Some(name))
}

pub(super) fn temporary(name: &str) -> bool {
    if matches!(name, "state-backup.json.tmp" | "profile-store.v1.tmp") {
        return true;
    }
    let Some(stem) = name.strip_prefix('.').and_then(|s| s.strip_suffix(".tmp")) else {
        return false;
    };
    let mut parts = stem.rsplitn(3, '.');
    let number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    parts.next().is_some_and(number)
        && parts.next().is_some_and(number)
        && parts.next().is_some_and(known)
}

pub(super) fn files(dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    if crate::app_paths::is_link(dir) {
        return Err("portable config directory is a link".into());
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(files),
        Err(error) => return Err(io(error)),
    };
    for entry in entries {
        let entry = entry.map_err(io)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if (known(name) || temporary(name)) && regular(&entry.path())? {
            files.push(entry.path());
        }
    }
    if files.len() > MAX_FILES {
        return Err("too many portable storage files".into());
    }
    Ok(files)
}

fn write_new(path: &Path, body: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io)?;
    file.write_all(body)
        .and_then(|()| file.sync_all())
        .map_err(io)
}

fn prepare(dir: &Path, staged: &[PreparedSecret]) -> Result<(), String> {
    let stage = dir.join(STAGE);
    if staged.is_empty() || staged.len() > MAX_FILES {
        return Err("invalid portable generation".into());
    }
    fs::create_dir(&stage).map_err(io)?;
    let mut manifest = Manifest::new();
    for (index, (path, body)) in staged.iter().enumerate() {
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or("invalid portable filename")?;
        if path.parent() != Some(dir) || !(known(name) || temporary(name)) || !regular(path)? {
            return Err("invalid portable storage target".into());
        }
        write_new(&stage.join(format!("{index}.new")), body)?;
        manifest.push((name.into(), Blake2s256::digest(body.as_slice()).into()));
    }
    let data = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    write_new(&stage.join(PREPARING), &data)?;
    crate::atomic_file::replace_file(
        &stage.join(PREPARING),
        &stage.join(READY),
        "portable journal",
    )
}

fn discard_preparation(stage: &Path) -> Result<(), String> {
    for entry in fs::read_dir(stage).map_err(io)? {
        let entry = entry.map_err(io)?;
        let name = entry.file_name();
        let name = name.to_str().ok_or("unknown portable transaction file")?;
        let index = name
            .strip_suffix(".new")
            .and_then(|s| s.parse::<usize>().ok());
        if (name != PREPARING
            && !index.is_some_and(|i| i < MAX_FILES && name == format!("{i}.new")))
            || !regular(&entry.path())?
        {
            return Err("unexpected portable transaction file".into());
        }
        fs::remove_file(entry.path()).map_err(io)?;
    }
    fs::remove_dir(stage).map_err(io)
}

pub(super) fn pending(dir: &Path) -> Result<bool, String> {
    let stage = dir.join(STAGE);
    match fs::symlink_metadata(stage) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err("unsafe portable transaction directory".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(io(error)),
    }
}

pub(super) fn recover(dir: &Path) -> Result<(), String> {
    if !pending(dir)? {
        return Ok(());
    }
    let stage = dir.join(STAGE);
    let journal = stage.join(READY);
    if !regular(&journal)? {
        return discard_preparation(&stage);
    }
    if fs::metadata(&journal).map_err(io)?.len() > 128 * 1024 {
        return Err("oversized portable journal".into());
    }
    let manifest: Manifest = serde_json::from_slice(&fs::read(&journal).map_err(io)?)
        .map_err(|_| "invalid portable journal")?;
    if manifest.is_empty() || manifest.len() > MAX_FILES {
        return Err("invalid portable generation".into());
    }
    let mut plan = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (index, (name, hash)) in manifest.iter().enumerate() {
        if !(known(name) || temporary(name)) || !seen.insert(name) {
            return Err("unexpected portable transaction target".into());
        }
        let target = dir.join(name);
        let source = stage.join(format!("{index}.new"));
        let prepared = regular(&source)?;
        let installed = regular(&target)?;
        if !prepared && !installed {
            return Err("missing portable generation file".into());
        }
        let bytes = zeroize::Zeroizing::new(
            fs::read(if prepared { &source } else { &target }).map_err(io)?,
        );
        let digest: [u8; 32] = Blake2s256::digest(bytes.as_slice()).into();
        if digest != *hash {
            return Err("damaged portable generation file".into());
        }
        if prepared {
            plan.push((source, target));
        }
    }
    for (source, target) in plan {
        crate::atomic_file::replace_file(&source, &target, "portable generation")?;
    }
    fs::remove_file(journal).map_err(io)?;
    fs::remove_dir(stage).map_err(io)
}

pub(super) fn commit(staged: &[PreparedSecret]) -> Result<(), String> {
    let Some((path, _)) = staged.first() else {
        return Ok(());
    };
    let dir = path.parent().ok_or("missing portable config directory")?;
    if pending(dir)? {
        return Err("unfinished portable transaction".into());
    }
    if let Err(error) = prepare(dir, staged) {
        recover(dir)?;
        return Err(error);
    }
    recover(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    #[test]
    fn interrupted_generation_finishes_after_each_possible_rename() {
        let root = super::super::tests::scratch_dir("resume-rekey");
        let files = [
            "state-backup.json",
            "profile-store.v1",
            ".warp.json.42.1.tmp",
            "state-backup.json.tmp",
        ];
        let staged: Vec<_> = files
            .iter()
            .enumerate()
            .map(|(i, name)| (root.join(name), Zeroizing::new(vec![i as u8 + 1])))
            .collect();
        for count in 0..=files.len() {
            for (file, _) in &staged {
                fs::write(file, [0]).unwrap();
            }
            prepare(&root, &staged).unwrap();
            for (i, (file, _)) in staged.iter().enumerate().take(count) {
                crate::atomic_file::replace_file(
                    &root.join(STAGE).join(format!("{i}.new")),
                    file,
                    "test",
                )
                .unwrap();
            }
            recover(&root).unwrap();
            recover(&root).unwrap();
            for (file, after) in &staged {
                assert_eq!(fs::read(file).unwrap(), after.as_slice());
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unpublished_changes_are_discarded_and_damaged_commits_block_access() {
        let root = super::super::tests::scratch_dir("damaged-rekey");
        let file = root.join("profile-store.v1");
        fs::write(&file, [1]).unwrap();
        let stage = root.join(STAGE);
        fs::create_dir(&stage).unwrap();
        fs::write(stage.join("0.new"), [2]).unwrap();
        recover(&root).unwrap();
        assert_eq!(fs::read(&file).unwrap(), [1]);
        prepare(&root, &[(file.clone(), Zeroizing::new(vec![2]))]).unwrap();
        fs::write(stage.join("0.new"), [0]).unwrap();
        assert!(recover(&root).is_err());
        assert_eq!(fs::read(&file).unwrap(), [1]);
        assert!(pending(&root).unwrap());
        assert!(!temporary("../warp.json.tmp"));
        assert!(!temporary(".warp.json.foreign.tmp"));
        fs::remove_dir_all(root).unwrap();
    }
}
