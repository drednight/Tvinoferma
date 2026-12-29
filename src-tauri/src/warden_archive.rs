//! ZIP-архив записи Warden.
//!
//! После остановки записи папка с `запись.pcap`, ключами и краткой сводкой
//! упаковывается в один `.zip`, а исходная папка (включая дублирующие
//! расшифрованные потоки) удаляется. Для разбора архив читается напрямую,
//! без распаковки на диск.

use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const ARCHIVE_ERROR: &str = "warden_archive_failed";

#[cfg_attr(not(feature = "warden-private"), allow(dead_code))]
pub(crate) fn write_zip(archive: &Path, files: &[(String, PathBuf)]) -> Result<u64, String> {
    let Some(parent) = archive.parent() else {
        return Err(ARCHIVE_ERROR.to_string());
    };
    fs::create_dir_all(parent).map_err(|_| ARCHIVE_ERROR.to_string())?;
    let name = archive
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| ARCHIVE_ERROR.to_string())?;
    let temp = parent.join(format!("{name}.tmp"));
    let _ = fs::remove_file(&temp);
    let result = (|| -> Result<u64, String> {
        let file = File::create(&temp).map_err(|_| ARCHIVE_ERROR.to_string())?;
        let mut writer = ZipWriter::new(BufWriter::new(file));
        // Потоки и pcap уже зашифрованы/плохо сжимаются: Stored сильно дешевле
        // по CPU при остановке записи и почти не увеличивает архив.
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o644);
        let mut total = 0u64;
        for (entry_name, path) in files {
            if !path.is_file() {
                continue;
            }
            writer
                .start_file(entry_name.clone(), options)
                .map_err(|_| ARCHIVE_ERROR.to_string())?;
            let source = File::open(path).map_err(|_| ARCHIVE_ERROR.to_string())?;
            total += std::io::copy(&mut BufReader::new(source), &mut writer)
                .map_err(|_| ARCHIVE_ERROR.to_string())?;
        }
        let mut out = writer.finish().map_err(|_| ARCHIVE_ERROR.to_string())?;
        out.flush().map_err(|_| ARCHIVE_ERROR.to_string())?;
        Ok(total)
    })();
    match result {
        Ok(total) => {
            if fs::rename(&temp, archive).is_err() {
                let _ = fs::remove_file(&temp);
                return Err(ARCHIVE_ERROR.to_string());
            }
            Ok(total)
        }
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Err(error)
        }
    }
}

#[cfg_attr(not(feature = "warden-private"), allow(dead_code))]
pub(crate) fn entry_names(archive: &Path) -> Result<Vec<String>, String> {
    let file = File::open(archive).map_err(|_| ARCHIVE_ERROR.to_string())?;
    let mut zip = ZipArchive::new(BufReader::new(file)).map_err(|_| ARCHIVE_ERROR.to_string())?;
    let mut names = Vec::with_capacity(zip.len());
    for i in 0..zip.len() {
        let entry = zip.by_index(i).map_err(|_| ARCHIVE_ERROR.to_string())?;
        names.push(entry.name().to_string());
    }
    Ok(names)
}

pub(crate) fn read_entry(archive: &Path, name: &str) -> Result<Option<Vec<u8>>, String> {
    let file = File::open(archive).map_err(|_| ARCHIVE_ERROR.to_string())?;
    let mut zip = ZipArchive::new(BufReader::new(file)).map_err(|_| ARCHIVE_ERROR.to_string())?;
    let mut entry = match zip.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(_) => return Err(ARCHIVE_ERROR.to_string()),
    };
    let mut out = Vec::with_capacity(entry.size().min(16 * 1024 * 1024) as usize);
    entry
        .read_to_end(&mut out)
        .map_err(|_| ARCHIVE_ERROR.to_string())?;
    Ok(Some(out))
}
