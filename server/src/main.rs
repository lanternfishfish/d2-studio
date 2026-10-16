//! D2 Studio 的本地服务：把 Vite 打包出来的 `dist/` 整个嵌进二进制里，
//! 启动后监听本机端口，用默认浏览器打开。
//!
//! 前端本来就是纯静态页面（D2 编译器的 WASM 在浏览器里跑），所以这里只需要
//! 一个够用的静态文件服务，不需要任何后端逻辑，也不需要联网。

use std::io::Cursor;
use std::process;
use std::sync::Arc;
use std::thread;

use clap::{ArgAction, CommandFactory, Parser};
use rust_embed::RustEmbed;
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

/// 嵌入 `npm run build` 的产物。
///
/// 路径相对于本 crate 的 Cargo.toml。release 构建会真正嵌进二进制；
/// debug 构建则从磁盘读取，方便改前端时不用重编 Rust。
#[derive(RustEmbed)]
#[folder = "../dist"]
struct Assets;

const DEFAULT_PORT: u16 = 8360;

/// 首选端口被占用时，往后最多再试多少个
const PORT_SCAN: u16 = 20;

const WORKER_THREADS: usize = 4;

#[derive(Parser, Debug)]
#[command(
    name = "d2studio",
    bin_name = "d2studio",
    version,
    about = "D2 Studio —— 所见即所得的 D2 架构图编辑器",
    before_help = "\n启动一个只监听本机的服务，把地址打印出来，用浏览器打开即可。\n\
                   左边写 D2 代码，右边实时渲染。\n\n\
                   D2 编译器（WASM）就在网页里跑，没有后端，也不需要联网。",
    after_help = "例子:\n    \
                  d2studio                  在 127.0.0.1:8360 上打开\n    \
                  d2studio -p 9000          换个端口\n    \
                  d2studio -H 0.0.0.0       让同一局域网的其他设备也能访问\n\n\
                  端口被占用时会自动往后找一个空闲的，并告诉你实际用的是哪个。",
    // 关掉内置的 help/version 参数，自己声明，好让它们和中文字段归到同一个分组里
    disable_help_flag = true,
    disable_version_flag = true,
    help_template = "{about-with-newline}{before-help}用法:\n    {usage}\n\n{all-args}{after-help}"
)]
struct Cli {
    /// 监听端口 [默认: 8360]
    #[arg(
        short, long,
        value_name = "端口",
        default_value_t = DEFAULT_PORT,
        hide_default_value = true,
        help_heading = "选项"
    )]
    port: u16,

    /// 监听地址 [默认: 127.0.0.1]
    #[arg(
        short = 'H', long,
        value_name = "地址",
        default_value = "127.0.0.1",
        hide_default_value = true,
        help_heading = "选项"
    )]
    host: String,

    /// 显示这份帮助
    #[arg(short = 'h', long, action = ArgAction::SetTrue, help_heading = "选项")]
    help: bool,

    /// 显示版本号
    #[arg(short = 'V', long, action = ArgAction::SetTrue, help_heading = "选项")]
    version: bool,
}

fn main() {
    let cli = Cli::parse();

    if cli.help {
        // print_help 用的是短格式：每个选项一行，比默认的长格式好读
        let _ = Cli::command().print_help();
        return;
    }
    if cli.version {
        println!("d2studio {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    if let Err(message) = run(cli) {
        eprintln!("\n  启动失败：{message}\n");
        process::exit(1);
    }
}

fn run(cli: Cli) -> Result<(), String> {
    if Assets::get("index.html").is_none() {
        return Err(
            "二进制里没有前端资源。请先在项目根目录跑 `npm run build`，再重新编译本程序".into(),
        );
    }

    let (server, port, fell_back) = bind(&cli)?;
    let url = format!("http://{}:{}/", shown_host(&cli.host), port);

    banner(&cli, port, fell_back, &url);

    let server = Arc::new(server);
    let mut workers = Vec::with_capacity(WORKER_THREADS);
    for _ in 0..WORKER_THREADS {
        let server = Arc::clone(&server);
        workers.push(thread::spawn(move || {
            while let Ok(request) = server.recv() {
                serve(request);
            }
        }));
    }
    for worker in workers {
        let _ = worker.join();
    }
    Ok(())
}

fn banner(cli: &Cli, port: u16, fell_back: bool, url: &str) {
    println!();
    println!("  D2 Studio  v{}", env!("CARGO_PKG_VERSION"));
    println!("  {}", "─".repeat(40));

    if fell_back {
        println!("  提示：端口 {} 被占用，已改用 {port}", cli.port);
        println!();
    }
    if !is_loopback(&cli.host) {
        println!("  注意：正在监听 {}，同网络的其他设备也能访问。", cli.host);
        println!();
    }

    println!("  用浏览器打开这个地址：");
    println!();
    println!("      {url}");
    println!();
    println!("  换端口用 -p，看全部参数用 --help。Ctrl+C 停止。");
    println!();
}

/// 绑定端口。首选端口被占用时依次往后试，返回实际用上的端口。
fn bind(cli: &Cli) -> Result<(Server, u16, bool), String> {
    let mut candidates = vec![cli.port];
    if cli.port != 0 {
        for offset in 1..=PORT_SCAN {
            if let Some(next) = cli.port.checked_add(offset) {
                candidates.push(next);
            }
        }
    }

    let mut last_error = String::new();
    for port in candidates {
        match Server::http((cli.host.as_str(), port)) {
            Ok(server) => {
                let actual = server
                    .server_addr()
                    .to_ip()
                    .map(|addr| addr.port())
                    .unwrap_or(port);
                let fell_back = cli.port != 0 && actual != cli.port;
                return Ok((server, actual, fell_back));
            }
            Err(e) => last_error = e.to_string(),
        }
    }
    Err(format!("{}:{} —— {last_error}", cli.host, cli.port))
}

/// 监听通配地址时，给人看的链接仍指向本机
fn shown_host(host: &str) -> &str {
    match host {
        "0.0.0.0" | "::" | "[::]" => "127.0.0.1",
        other => other,
    }
}

fn is_loopback(host: &str) -> bool {
    host == "localhost" || host == "::1" || host.starts_with("127.")
}

/* ── 静态文件服务 ───────────────────────────────────────── */

fn serve(request: Request) {
    let path = normalize_path(request.url());

    let Some(asset) = Assets::get(&path) else {
        let _ = request.respond(page_not_found(&path));
        return;
    };

    let is_head = *request.method() == Method::Head;
    let data = if is_head {
        Vec::new().into()
    } else {
        asset.data
    };
    let length = data.len();

    let headers = vec![
        header("Content-Type", mime_of(&path)),
        header("Cache-Control", cache_policy(&path)),
        header("X-Content-Type-Options", "nosniff"),
    ];

    let response = Response::new(
        StatusCode(200),
        headers,
        Cursor::new(data),
        Some(length),
        None,
    );
    let _ = request.respond(response);
}

/// 把请求路径变成一个去掉了前导斜杠、查询串和安全隐患的资源键。
fn normalize_path(url: &str) -> String {
    let raw = url.split('?').next().unwrap_or("/");
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() {
        return "index.html".to_string();
    }
    // 嵌入表是按精确键查的，`..` 本来就查不到；这里显式挡一下更清楚
    if trimmed.split('/').any(|seg| seg == ".." || seg == ".") {
        return String::new();
    }
    trimmed.to_string()
}

fn cache_policy(path: &str) -> &'static str {
    // Vite 产出的文件名带内容哈希，可以放心长缓存；
    // 其余一律不缓存，这样重新编译二进制后刷新就是新版
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    }
}

fn mime_of(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn page_not_found(path: &str) -> Response<Cursor<Vec<u8>>> {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>404</title>\
         <body style=\"font:14px/1.6 system-ui;padding:40px;background:#0e1116;color:#e6ebf2\">\
         <h1 style=\"font-size:18px\">404</h1>\
         <p><code>/{}</code> 不在这个二进制里。</p>\
         <p><a style=\"color:#6c8cff\" href=\"/\">回到编辑器</a></p>",
        html_escape(path)
    );
    Response::from_string(body)
        .with_status_code(404)
        .with_header(header("Content-Type", "text/html; charset=utf-8"))
        .with_header(header("Cache-Control", "no-cache"))
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn header(name: &str, value: &str) -> Header {
    Header::from_bytes(name.as_bytes(), value.as_bytes()).expect("静态 header 一定是合法的")
}
