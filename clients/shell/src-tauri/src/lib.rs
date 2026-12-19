/* Libry 薄壳 — 壳内没有知识库业务逻辑：默认窗口加载 ui/（首启/换服务器页），
用户填入自家 Libry 服务器地址后由前端 location.replace 跳转，此后 WebView
即与浏览器访问等价（登录、Service Worker 离线缓存全部由服务端 Web 层承担）。
唯一的自定义 IPC 是 export_html：弹出系统保存框并写入本次 HTML 导出内容；
远程页面没有通用对话框、文件系统或其他应用命令权限。

导航策略：本库（当前加载的主机 / 同主机）与壳自带页面留在 WebView 内；
其余 http(s)、mailto、tel 链接交给系统默认应用（Android 即系统浏览器），
WebView 不加载外部页面（B 站等站点在 WebView 内会跳错误页）。 */

use std::io::Write;
use std::sync::{Arc, Mutex};

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{Manager, Runtime, Url};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_fs::{FsExt, OpenOptions};
use tauri_plugin_opener::OpenerExt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavigationAction {
    /// 在当前 WebView 内加载（壳页面或本库页面）。
    Allow,
    /// 交给系统默认浏览器 / 默认 handler 打开，并阻止 WebView 加载。
    External,
    /// 直接丢弃（javascript:、data: 等不应触发的协议）。
    Deny,
}

/// Tauri 自带页面：桌面端 tauri://localhost，Windows/Android http(s)://tauri.localhost。
fn is_shell_url(url: &Url) -> bool {
    url.scheme() == "tauri"
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"))
}

/// 同一主机视为本库：允许 http→https 跳转（反向代理常见），也覆盖同主机的站内链接。
fn is_same_site(current: &Url, target: &Url) -> bool {
    matches!(current.scheme(), "http" | "https")
        && matches!(target.scheme(), "http" | "https")
        && current.host_str().is_some()
        && current.host_str() == target.host_str()
}

fn decide_navigation(current: Option<&Url>, target: &Url) -> NavigationAction {
    if target.scheme() == "about" {
        return NavigationAction::Allow;
    }
    if is_shell_url(target) {
        return NavigationAction::Allow;
    }
    if let Some(current) = current {
        if is_same_site(current, target) {
            return NavigationAction::Allow;
        }
        // 壳的连接页（tauri origin）可以跳到用户填写的任意服务器地址。
        if is_shell_url(current) && matches!(target.scheme(), "http" | "https") {
            return NavigationAction::Allow;
        }
    } else if matches!(target.scheme(), "http" | "https") {
        // on_page_load 还没通知到之前（启动首屏）不拦截，避免把初始加载当成外链。
        return NavigationAction::Allow;
    }
    match target.scheme() {
        "http" | "https" | "mailto" | "tel" => NavigationAction::External,
        _ => NavigationAction::Deny,
    }
}

/// 外部链接交给系统浏览器。
///
/// 当前 URL 由 on_page_load 缓存在内存里：on_navigation 跑在 Android 的
/// shouldOverrideUrlLoading 主线程回调上，此时同步调 webview.url() 会等主线程回环而死锁。
fn external_link_plugin<R: Runtime>() -> TauriPlugin<R> {
    let current_url: Arc<Mutex<Option<Url>>> = Arc::new(Mutex::new(None));
    let load_state = Arc::clone(&current_url);
    let nav_state = current_url;

    PluginBuilder::new("libry-external-links")
        .on_page_load(move |_webview, payload| {
            if let Ok(mut slot) = load_state.lock() {
                *slot = Some(payload.url().clone());
            }
        })
        .on_navigation(move |webview, url| {
            let current = nav_state.lock().ok().and_then(|slot| slot.clone());
            match decide_navigation(current.as_ref(), url) {
                NavigationAction::Allow => true,
                NavigationAction::Deny => false,
                NavigationAction::External => {
                    let url = url.clone();
                    let app = webview.app_handle().clone();
                    // open_url 在 Android 上会同步等主线程回环，必须离开 shouldOverride 的主线程。
                    std::thread::spawn(move || {
                        if let Err(err) = app.opener().open_url(url.as_str(), None::<&str>) {
                            eprintln!("[libry] failed to open external url {url}: {err}");
                        }
                    });
                    false
                }
            }
        })
        .build()
}

fn safe_export_file_name(raw: &str) -> String {
    let mut name = raw
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if name.chars().count() > 120 {
        name = name.chars().take(120).collect();
    }
    name = name.trim().trim_end_matches(['.', ' ']).to_string();
    if name.is_empty() {
        name = "article".to_string();
    }
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".html") {
        name.truncate(name.len() - 5);
    } else if lower.ends_with(".htm") {
        name.truncate(name.len() - 4);
    }
    name.push_str(".html");
    name
}

#[tauri::command]
async fn export_html<R: Runtime>(
    window: tauri::Window<R>,
    file_name: String,
    html: String,
) -> Result<bool, String> {
    let mut dialog = window
        .dialog()
        .file()
        .add_filter("HTML", &["html"])
        .set_file_name(safe_export_file_name(&file_name));
    #[cfg(desktop)]
    {
        dialog = dialog.set_parent(&window);
    }
    let Some(path) = dialog.blocking_save_file() else {
        return Ok(false);
    };
    let mut options = OpenOptions::new();
    options.read(false).write(true).truncate(true).create(true);
    let mut file = window
        .fs()
        .open(path, options)
        .map_err(|err| err.to_string())?;
    file.write_all(html.as_bytes())
        .map_err(|err| err.to_string())?;
    file.flush().map_err(|err| err.to_string())?;
    Ok(true)
}

/// mobile_entry_point 在 Android/iOS 目标下导出移动端所需的 JNI 入口符号（桌面端为空操作）
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![export_html])
        // 只借用它的 open_url：默认的 JS 点击脚本需要远程页 IPC 权限，这里关掉。
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(external_link_plugin())
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        raw.parse().unwrap()
    }

    #[test]
    fn same_site_navigation_stays_in_app() {
        let current = url("https://kb.example.com/docs/a");
        assert_eq!(
            decide_navigation(
                Some(&current),
                &url("https://kb.example.com/api/doc?file=b")
            ),
            NavigationAction::Allow
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("https://kb.example.com/page")),
            NavigationAction::Allow
        );
        assert_eq!(
            decide_navigation(
                Some(&url("http://kb.example.com/")),
                &url("https://kb.example.com/")
            ),
            NavigationAction::Allow
        );
    }

    #[test]
    fn external_links_go_to_the_system_browser() {
        let current = url("https://kb.example.com/docs/a");
        assert_eq!(
            decide_navigation(
                Some(&current),
                &url("https://www.bilibili.com/video/BV1dThvzWEXU#reply274765948256")
            ),
            NavigationAction::External
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("https://www.douban.com/group/29070/")),
            NavigationAction::External
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("mailto:kb@example.com")),
            NavigationAction::External
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("https://www.bilibili.com/")),
            NavigationAction::External
        );
    }

    #[test]
    fn shell_pages_and_connect_flow_stay_in_app() {
        let shell = url("http://tauri.localhost/index.html");
        assert_eq!(
            decide_navigation(Some(&shell), &url("https://kb.example.com/")),
            NavigationAction::Allow
        );
        assert_eq!(
            decide_navigation(Some(&url("https://kb.example.com/")), &shell),
            NavigationAction::Allow
        );
        assert_eq!(
            decide_navigation(
                Some(&shell),
                &url("http://tauri.localhost/webapp/index.html#/list")
            ),
            NavigationAction::Allow
        );
        assert_eq!(
            decide_navigation(None, &url("https://kb.example.com/")),
            NavigationAction::Allow
        );
    }

    #[test]
    fn dangerous_schemes_are_blocked() {
        let current = url("https://kb.example.com/docs/a");
        assert_eq!(
            decide_navigation(Some(&current), &url("javascript:alert(1)")),
            NavigationAction::Deny
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("data:text/html,hi")),
            NavigationAction::Deny
        );
        assert_eq!(
            decide_navigation(Some(&current), &url("about:blank")),
            NavigationAction::Allow
        );
    }

    #[test]
    fn export_file_name_is_safe_and_html_only() {
        assert_eq!(safe_export_file_name("贝叶斯更新"), "贝叶斯更新.html");
        assert_eq!(safe_export_file_name("../a/b\\c"), ".._a_b_c.html");
        assert_eq!(safe_export_file_name("notes.HTM"), "notes.html");
        assert_eq!(safe_export_file_name(" . "), "article.html");
        assert_eq!(
            safe_export_file_name(&"长".repeat(200)),
            "长".repeat(120) + ".html"
        );
    }
}
