/* Libry 薄壳 — 壳内没有任何业务逻辑：默认窗口加载 ui/（首启/换服务器页），
用户填入自家 Libry 服务器地址后由前端 location.replace 跳转，此后 WebView
即与浏览器访问等价（登录、Service Worker 离线缓存全部由服务端 Web 层承担）。
不定义任何 Tauri command，远程页面默认无 IPC 权限，天然隔离。

导航策略：本库（当前加载的主机 / 同主机）与壳自带页面留在 WebView 内；
其余 http(s)、mailto、tel 链接交给系统默认应用（Android 即系统浏览器），
WebView 不加载外部页面（B 站等站点在 WebView 内会跳错误页）。 */

use std::sync::{Arc, Mutex};

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::{Manager, Runtime, Url};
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

/// mobile_entry_point 在 Android/iOS 目标下导出移动端所需的 JNI 入口符号（桌面端为空操作）
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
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
}
