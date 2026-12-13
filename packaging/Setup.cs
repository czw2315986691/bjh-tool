using System;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

public class SetupForm : Form
{
    const string APP_NAME = "百家号发布助手";
    const string APP_VERSION = "1.2.0";
    const string MAGIC = "BJHPKG01";
    const string UNINST_KEY = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\BjhPublishTool";

    TextBox txtDir;
    CheckBox chkDesktop;
    CheckBox chkRun;
    Button btnBrowse;
    Button btnInstall;
    Button btnCancel;
    ProgressBar bar;
    Label lblStatus;
    Label lblPct;

    bool silent;
    string silentDir;
    volatile bool installing;

    public SetupForm()
    {
        Text = APP_NAME + " 安装程序 v" + APP_VERSION;
        ClientSize = new Size(560, 300);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Font = new Font("Microsoft YaHei UI", 9f);

        Label title = new Label();
        title.Text = APP_NAME;
        title.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
        title.SetBounds(24, 18, 400, 34);
        Controls.Add(title);

        Label sub = new Label();
        sub.Text = "视频批量发布工具  ·  版本 " + APP_VERSION + "  ·  约 1.1 GB";
        sub.ForeColor = Color.Gray;
        sub.SetBounds(26, 54, 500, 22);
        Controls.Add(sub);

        Label l1 = new Label();
        l1.Text = "安装位置：";
        l1.SetBounds(26, 94, 80, 22);
        Controls.Add(l1);

        txtDir = new TextBox();
        txtDir.SetBounds(106, 91, 330, 26);
        txtDir.Text = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "BjhPublishTool");
        Controls.Add(txtDir);

        btnBrowse = new Button();
        btnBrowse.Text = "浏览…";
        btnBrowse.SetBounds(444, 90, 88, 27);
        btnBrowse.Click += delegate { Browse(); };
        Controls.Add(btnBrowse);

        chkDesktop = new CheckBox();
        chkDesktop.Text = "创建桌面快捷方式";
        chkDesktop.Checked = true;
        chkDesktop.SetBounds(106, 128, 200, 22);
        Controls.Add(chkDesktop);

        chkRun = new CheckBox();
        chkRun.Text = "安装完成后立即运行";
        chkRun.Checked = true;
        chkRun.SetBounds(310, 128, 200, 22);
        Controls.Add(chkRun);

        bar = new ProgressBar();
        bar.SetBounds(26, 168, 506, 18);
        Controls.Add(bar);

        lblStatus = new Label();
        lblStatus.Text = "准备就绪，点「开始安装」。";
        lblStatus.SetBounds(26, 192, 430, 22);
        Controls.Add(lblStatus);

        lblPct = new Label();
        lblPct.Text = "";
        lblPct.SetBounds(460, 192, 72, 22);
        lblPct.TextAlign = ContentAlignment.MiddleRight;
        Controls.Add(lblPct);

        btnInstall = new Button();
        btnInstall.Text = "开始安装";
        btnInstall.SetBounds(336, 232, 96, 32);
        btnInstall.Click += delegate { StartInstall(); };
        Controls.Add(btnInstall);

        btnCancel = new Button();
        btnCancel.Text = "退出";
        btnCancel.SetBounds(440, 232, 92, 32);
        btnCancel.Click += delegate { Close(); };
        Controls.Add(btnCancel);

        AcceptButton = btnInstall;
        CancelButton = btnCancel;
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        if (silent)
        {
            Hide();
            string dir = silentDir;
            if (string.IsNullOrEmpty(dir))
                dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "BjhPublishTool");
            try
            {
                DoInstall(dir, true, false, delegate(string msg, int pct) { });
                Environment.ExitCode = 0;
            }
            catch (Exception ex)
            {
                File.WriteAllText(Path.Combine(Path.GetTempPath(), "bjh-setup-error.log"), ex.ToString(), Encoding.UTF8);
                Environment.ExitCode = 1;
            }
            Close();
            return;
        }
    }

    void Browse()
    {
        FolderBrowserDialog d = new FolderBrowserDialog();
        d.Description = "选择安装到哪个文件夹（可以选 D 盘）";
        d.ShowNewFolderButton = true;
        if (Directory.Exists(txtDir.Text)) d.SelectedPath = txtDir.Text;
        if (d.ShowDialog(this) == DialogResult.OK) txtDir.Text = d.SelectedPath;
    }

    void StartInstall()
    {
        if (installing) return;
        string dir = txtDir.Text.Trim();
        if (dir.Length == 0)
        {
            MessageBox.Show(this, "请先选择安装位置。", APP_NAME, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return;
        }
        try
        {
            Directory.CreateDirectory(dir);
            string probe = Path.Combine(dir, ".bjh-write-test.tmp");
            File.WriteAllText(probe, "ok");
            File.Delete(probe);
        }
        catch (Exception ex)
        {
            MessageBox.Show(this, "这个位置不能写入（可能需要管理员权限）：\r\n" + ex.Message +
                "\r\n\r\n建议换一个目录，例如 D:\\BjhPublishTool", APP_NAME, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        installing = true;
        btnInstall.Enabled = false;
        btnBrowse.Enabled = false;
        txtDir.Enabled = false;
        chkDesktop.Enabled = false;
        chkRun.Enabled = false;

        bool desktop = chkDesktop.Checked;
        bool run = chkRun.Checked;

        Thread t = new Thread(delegate()
        {
            try
            {
                DoInstall(dir, desktop, run, delegate(string msg, int pct)
                {
                    try
                    {
                        BeginInvoke((MethodInvoker)delegate()
                        {
                            lblStatus.Text = msg;
                            bar.Value = Math.Max(0, Math.Min(100, pct));
                            lblPct.Text = pct + "%";
                        });
                    }
                    catch { }
                });
                BeginInvoke((MethodInvoker)delegate()
                {
                    lblStatus.Text = "安装完成！";
                    bar.Value = 100;
                    lblPct.Text = "100%";
                    MessageBox.Show(this, "安装完成！\r\n\r\n程序位置：" + dir +
                        "\r\n桌面快捷方式：" + (desktop ? "已创建" : "未创建"),
                        APP_NAME, MessageBoxButtons.OK, MessageBoxIcon.Information);
                    Close();
                });
            }
            catch (Exception ex)
            {
                BeginInvoke((MethodInvoker)delegate()
                {
                    installing = false;
                    btnInstall.Enabled = true;
                    btnBrowse.Enabled = true;
                    txtDir.Enabled = true;
                    MessageBox.Show(this, "安装失败：\r\n" + ex.Message, APP_NAME,
                        MessageBoxButtons.OK, MessageBoxIcon.Error);
                });
            }
        });
        t.IsBackground = true;
        t.Start();
    }

    delegate void ProgressCb(string msg, int pct);

    void DoInstall(string dir, bool desktopIcon, bool runAfter, ProgressCb cb)
    {
        dir = Path.GetFullPath(dir);
        cb("正在准备…", 1);

        string tmpZip = Path.Combine(Path.GetTempPath(), "bjh-payload-" + Guid.NewGuid().ToString("N") + ".zip");
        ExtractPayloadToFile(tmpZip);
        cb("正在解压程序文件…", 5);

        using (FileStream fs = File.OpenRead(tmpZip))
        using (ZipArchive zip = new ZipArchive(fs, ZipArchiveMode.Read))
        {
            int total = 0;
            foreach (ZipArchiveEntry e in zip.Entries) total++;
            int done = 0;

            foreach (ZipArchiveEntry e in zip.Entries)
            {
                done++;
                string rel = e.FullName.Replace('/', Path.DirectorySeparatorChar);
                if (rel.StartsWith("BjhPublishTool" + Path.DirectorySeparatorChar))
                    rel = rel.Substring(("BjhPublishTool" + Path.DirectorySeparatorChar).Length);
                if (rel.Length == 0) continue;

                string target = Path.Combine(dir, rel);
                string targetFull = Path.GetFullPath(target);
                if (!targetFull.StartsWith(dir, StringComparison.OrdinalIgnoreCase)) continue;

                if (e.FullName.EndsWith("/"))
                {
                    Directory.CreateDirectory(targetFull);
                    continue;
                }
                string parent = Path.GetDirectoryName(targetFull);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                e.ExtractToFile(targetFull, true);

                if (done % 20 == 0 || done == total)
                {
                    int pct = 5 + (int)(85.0 * done / Math.Max(1, total));
                    cb("正在解压：" + rel + "  (" + done + "/" + total + ")", pct);
                }
            }
        }
        try { File.Delete(tmpZip); } catch { }

        cb("正在创建快捷方式…", 92);
        string exe = Path.Combine(dir, "node_modules\\electron\\dist\\BjhPublishTool.exe");
        CreateShortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            APP_NAME + ".lnk"), exe, dir);
        CreateStartMenu(APP_NAME + ".lnk", exe, dir);

        cb("正在写入卸载信息…", 96);
        WriteUninstaller(dir);
        WriteRegistry(dir);

        cb("完成", 100);

        if (runAfter && File.Exists(exe))
            System.Diagnostics.Process.Start(exe, "\"" + dir + "\" --no-sandbox");
    }

    void ExtractPayloadToFile(string destPath)
    {
        string self = Application.ExecutablePath;
        using (FileStream fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        {
            if (fs.Length < 16) throw new Exception("安装包不完整");
            fs.Seek(-16, SeekOrigin.End);
            byte[] trailer = new byte[16];
            fs.Read(trailer, 0, 16);
            string magic = Encoding.ASCII.GetString(trailer, 0, 8);
            if (magic != MAGIC) throw new Exception("安装包已损坏（找不到内置数据）");
            long len = BitConverter.ToInt64(trailer, 8);
            long start = fs.Length - 16 - len;
            if (start <= 0 || len <= 0) throw new Exception("安装包大小异常");

            fs.Seek(start, SeekOrigin.Begin);
            using (FileStream outFs = new FileStream(destPath, FileMode.Create, FileAccess.Write))
            {
                byte[] buf = new byte[1024 * 256];
                long left = len;
                while (left > 0)
                {
                    int n = fs.Read(buf, 0, (int)Math.Min(buf.Length, left));
                    if (n <= 0) break;
                    outFs.Write(buf, 0, n);
                    left -= n;
                }
            }
        }
    }

    void CreateShortcut(string lnkPath, string exe, string workdir)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(lnkPath));
            object shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
            object lnk = shell.GetType().InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
            lnk.GetType().InvokeMember("TargetPath", BindingFlags.SetProperty, null, lnk, new object[] { exe });
            lnk.GetType().InvokeMember("Arguments", BindingFlags.SetProperty, null, lnk, new object[] { "\"" + workdir + "\" --no-sandbox" });
            lnk.GetType().InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, lnk, new object[] { workdir });
            lnk.GetType().InvokeMember("IconLocation", BindingFlags.SetProperty, null, lnk, new object[] { Path.Combine(workdir, "ui\\icon.ico") + ",0" });
            lnk.GetType().InvokeMember("Description", BindingFlags.SetProperty, null, lnk, new object[] { APP_NAME });
            lnk.GetType().InvokeMember("Save", BindingFlags.InvokeMethod, null, lnk, null);
        }
        catch { }
    }

    void CreateStartMenu(string name, string exe, string workdir)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), APP_NAME);
            CreateShortcut(Path.Combine(dir, name), exe, workdir);
        }
        catch { }
    }

    void WriteUninstaller(string dir)
    {
        string ps = Path.Combine(dir, "uninstall.ps1");
        StringBuilder sb = new StringBuilder();
        sb.AppendLine("$ErrorActionPreference='SilentlyContinue'");
        sb.AppendLine("$dir = Split-Path -Parent $MyInvocation.MyCommand.Path");
        sb.AppendLine("$a = Read-Host '是否删除账号数据（账号本、登录态、发布记录）？输入 y 删除，直接回车保留'");
        sb.AppendLine("Get-Process -Name BjhPublishTool,electron -ErrorAction SilentlyContinue | Stop-Process -Force");
        sb.AppendLine("Start-Sleep -Milliseconds 500");
        sb.AppendLine("Remove-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) '" + APP_NAME + ".lnk') -Force");
        sb.AppendLine("Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) '" + APP_NAME + "') -Recurse -Force");
        sb.AppendLine("Remove-Item 'HKLM:\\" + UNINST_KEY + "' -Recurse -Force");
        sb.AppendLine("if ($a -eq 'y') {");
        sb.AppendLine("  Get-ChildItem $dir -Force | Remove-Item -Recurse -Force");
        sb.AppendLine("  Remove-Item $dir -Recurse -Force");
        sb.AppendLine("} else {");
        sb.AppendLine("  Get-ChildItem $dir -Force | Where-Object { $_.Name -notin @('data','profiles','inbox') } | Remove-Item -Recurse -Force");
        sb.AppendLine("  Write-Host ''");
        sb.AppendLine("  Write-Host '程序文件已删除，账号数据保留在：' $dir");
        sb.AppendLine("  Write-Host '确认不需要了可以手动删掉这个文件夹。'");
        sb.AppendLine("}");
        sb.AppendLine("Write-Host '卸载完成。按任意键退出…'");
        sb.AppendLine("$null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')");
        File.WriteAllText(ps, sb.ToString(), new UTF8Encoding(true));

        string cmd = Path.Combine(dir, "uninstall.cmd");
        File.WriteAllText(cmd,
            "@echo off\r\nchcp 65001 >nul\r\npowershell -NoProfile -ExecutionPolicy Bypass -File \"%~dp0uninstall.ps1\"\r\n",
            new UTF8Encoding(false));
    }

    void WriteRegistry(string dir)
    {
        try
        {
            string exe = Path.Combine(dir, "node_modules\\electron\\dist\\BjhPublishTool.exe");
            using (RegistryKey k = Registry.LocalMachine.CreateSubKey(UNINST_KEY))
            {
                k.SetValue("DisplayName", APP_NAME);
                k.SetValue("DisplayVersion", APP_VERSION);
                k.SetValue("Publisher", "个人开发");
                k.SetValue("InstallLocation", dir);
                k.SetValue("DisplayIcon", exe + ",0");
                k.SetValue("UninstallString", "cmd /c \"" + Path.Combine(dir, "uninstall.cmd") + "\"");
                k.SetValue("NoModify", 1, RegistryValueKind.DWord);
                k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                long sizeMb = 1100;
                k.SetValue("EstimatedSize", (int)sizeMb * 1024, RegistryValueKind.DWord);
            }
        }
        catch { }
    }

    [STAThread]
    public static void Main(string[] args)
    {
        bool silent = false;
        string dir = null;
        foreach (string a in args)
        {
            if (a.Equals("/S", StringComparison.OrdinalIgnoreCase) || a.Equals("/SILENT", StringComparison.OrdinalIgnoreCase))
                silent = true;
            else if (dir == null) dir = a;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        SetupForm f = new SetupForm();
        f.silent = silent;
        f.silentDir = dir;
        if (silent)
        {
            Application.Run(f);
        }
        else
        {
            Application.Run(f);
        }
        Application.Exit();
    }
}
