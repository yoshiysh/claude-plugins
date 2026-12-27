//! Lexical path arithmetic on snapshot paths. Nothing here touches the file system.

/// Resolve `rel` against `dir`, returning segments joined by `/` without `.`, `..` or a leading `/`.
pub fn join(dir: &str, rel: &str) -> String {
    let dir = if rel.starts_with('/') { "" } else { dir };
    let mut parts: Vec<&str> = Vec::new();
    for seg in dir.split(['/', '\\']).chain(rel.split(['/', '\\'])) {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts.join("/")
}

pub fn normalize(path: &str) -> String {
    join("", path)
}

pub fn directory(path: &str) -> &str {
    path.rsplit_once(['/', '\\']).map_or("", |(dir, _)| dir)
}

/// Directories containing the normalized path `file`, nearest first, ending with the root (`""`).
pub fn directories(file: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(directory(file)), |dir| {
        (!dir.is_empty()).then(|| directory(dir))
    })
}
