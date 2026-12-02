// Strings of the shell (tray menu, window title) from the same catalog as the window: src/locales/en.json.

use std::collections::HashMap;
use std::sync::OnceLock;

static CATALOG: OnceLock<HashMap<String, String>> = OnceLock::new();

/// The English message for `key`, or the key itself when the catalog has none (as the window's translator does).
pub fn t(key: &str) -> String {
    let catalog = CATALOG.get_or_init(|| serde_json::from_str(include_str!("../../src/locales/en.json")).unwrap_or_default());
    catalog.get(key).cloned().unwrap_or_else(|| key.to_string())
}
