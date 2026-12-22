// Native Windows console launcher. The service runs alongside the CLI in WSL2.
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

class Launcher {
    static bool WindowsPath(string path) {
        return Regex.IsMatch(path, @"^[a-zA-Z]:[\\/]");
    }

    static bool Project(string path) {
        return (path.StartsWith("/") || WindowsPath(path)) &&
               path.IndexOfAny(new [] {'\n','\r','\0','"'}) < 0;
    }

    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--self-test") {
            if (!Project("/home/me/project name") || !Project(@"C:\work files\repo") ||
                Project("--exec") || Project("relative") || Project("/x\n/y")) return 1;
            Console.WriteLine("PASS launcher paths");
            return 0;
        }
        Console.OutputEncoding = Encoding.UTF8;
        Console.InputEncoding = Encoding.UTF8;
        try {
            string wsl = Path.Combine(Environment.SystemDirectory, "wsl.exe");
            if (!File.Exists(wsl)) throw new Exception("请先安装 WSL2 和 Ubuntu 24.04 或更新版本。");
            Console.WriteLine("Agent Bridge  ·  Windows / WSL2");
            Console.WriteLine("仅连接默认 WSL2 发行版里的终端。请先在该环境启动 Codex 或 Claude Code。");
            Console.Write("输入原终端的项目完整路径，例如 /home/me/repo 或 C:\\work\\repo\n> ");
            string folder = (Console.ReadLine() ?? "").Trim().Trim('"');
            if (!Project(folder)) throw new Exception("需要完整路径。");
            Console.Write("选择网络 [1] 直连  [2] 允许 Iroh 公共中继和地址发现  [3] 仅本机\n手机无法直连 WSL2 时请选择 2。默认 1\n> ");
            string answer = Console.ReadLine();
            if (answer != "" && answer != "1" && answer != "2" && answer != "3")
                throw new Exception("请选择 1、2 或 3。");
            var p = new ProcessStartInfo(wsl);
            p.UseShellExecute = false;
            // Only constant syntax is parsed by bash. Project paths travel as data.
            p.Arguments = "--exec /bin/bash -c \"exec /bin/bash \\\"$AB_FOLDER/start-wsl.sh\\\"\"";
            var env = p.EnvironmentVariables;
            env["AB_FOLDER"] = AppDomain.CurrentDomain.BaseDirectory;
            env["AB_PROJECT"] = folder;
            env["AB_MODE"] = answer == "2" ? "relay" : answer == "3" ? "off" : "direct";
            string list = "AB_FOLDER/p:AB_MODE:AB_PROJECT" + (WindowsPath(folder) ? "/p" : "");
            env["WSLENV"] = list + (String.IsNullOrEmpty(env["WSLENV"]) ? "" : ":" + env["WSLENV"]);
            Console.WriteLine("在 Windows 浏览器打开下方 Open 后的完整私有链接。保持窗口运行，按 Ctrl+C 结束。");
            using (var process = Process.Start(p)) {
                process.WaitForExit();
                if (process.ExitCode != 0) throw new Exception("请检查默认发行版、项目目录和 glibc 版本。");
            }
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.Message);
            Console.WriteLine("按回车关闭");
            Console.ReadLine();
            return 1;
        }
    }
}
