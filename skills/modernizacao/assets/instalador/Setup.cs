// Instalador por diferenças: não leva conteúdo do jogo, guarda os originais e devolve byte a byte.
// Compilado por monta.py com o csc do Windows (C# 5). Uso sem janela: Setup.exe install|uninstall|status <jogo> "pasta"
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

class Game { public string Id, Name, Exe, Steam; public List<string> Clean = new List<string>(), Made = new List<string>(); }

class Item { public string Game, Path, Old, New, Source; public long Size; public int Id; }

class PatchError : Exception { public PatchError(string m) : base(m) { } }

static class Patch
{
    public const string Backup = "_mod_backup", Changed = "_mod_changed_files";
    public static readonly List<Game> Games = new List<Game>();
    static readonly ZipArchive zip = new ZipArchive(Assembly.GetExecutingAssembly().GetManifestResourceStream("payload"), ZipArchiveMode.Read);
    public static readonly List<Item> Items = Load();

    static List<Item> Load()
    {
        // config.txt vem do instalador.json: textos, jogos, caches a apagar e arquivos que o mod cria
        using (var s = new StreamReader(zip.GetEntry("config.txt").Open(), Encoding.UTF8))
            foreach (var line in s.ReadToEnd().Split('\n'))
            {
                var f = line.Split('\t');
                if (f[0] == "text") T.Put(f[1], f[2], f[3]);
                if (f[0] == "lang2") T.Second(f[1], f[2]);
                if (f[0] == "game") Games.Add(new Game { Id = f[1], Name = f[2], Exe = f[3].Replace('/', '\\'), Steam = f[4].Replace('/', '\\') });
                if (f[0] == "clean") Get(f[1]).Clean.Add(f[2].Replace('/', '\\'));
                if (f[0] == "made") Get(f[1]).Made.Add(f[2].Replace('/', '\\'));
            }
        var r = new List<Item>();
        using (var s = new StreamReader(zip.GetEntry("files.txt").Open(), Encoding.UTF8))
            foreach (var line in s.ReadToEnd().Split('\n'))
            {
                var f = line.Split('\t');
                r.Add(new Item { Id = r.Count, Game = f[0], Path = f[1].Replace('/', '\\'), Old = f[2], New = f[3], Size = long.Parse(f[4]), Source = f.Length > 5 ? f[5].Replace('/', '\\') : null });
            }
        return r;
    }

    public static Game Get(string id) { return Games.Find(g => g.Id == id); }

    public static List<Item> Of(string game) { return Items.FindAll(i => i.Game == game); }

    static string Hash(string path)
    {
        if (!File.Exists(path)) return "-";
        using (var sha = SHA256.Create())
        using (var s = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
    }

    static void Writable(string path)
    {
        if (File.Exists(path)) File.SetAttributes(path, File.GetAttributes(path) & ~FileAttributes.ReadOnly);
    }

    // Antes de mexer: com o jogo aberto o Windows não deixa gravar no exe nem nas DLLs, e a troca pararia no meio.
    static void Free(string dir, IEnumerable<string> paths)
    {
        foreach (var p in paths)
        {
            string f = System.IO.Path.Combine(dir, p);
            if (!File.Exists(f)) continue;
            var a = File.GetAttributes(f);
            try { File.SetAttributes(f, a & ~FileAttributes.ReadOnly); using (File.Open(f, FileMode.Open, FileAccess.ReadWrite)) { } }
            catch (IOException) { throw new PatchError(string.Format(T.S("locked"), p)); }
            finally { File.SetAttributes(f, a); }
        }
    }

    // A pasta é a do jogo quando tem o executável dele.
    public static bool IsGame(string game, string dir)
    {
        return Get(game) != null && dir != "" && File.Exists(System.IO.Path.Combine(dir, Get(game).Exe));
    }

    // "original", "installed" ou "other" (outra versão do mod, ou arquivos diferentes dos conhecidos)
    public static string Status(string game, string dir)
    {
        bool old = true, now = true;
        foreach (var i in Of(game))
        {
            var h = Hash(System.IO.Path.Combine(dir, i.Path));
            old &= h == i.Old;
            now &= h == i.New;
            if (!old && !now) return "other";
        }
        return now ? "installed" : "original";
    }

    // Direto de arquivo para arquivo: um arquivo de jogo pode ter meio gigabyte.
    static void Build(Item i, string from, string made)
    {
        var buf = new byte[1 << 16];
        using (var old = from == null ? Stream.Null : File.OpenRead(from))
        using (var o = File.Create(made))
        using (var r = new BinaryReader(zip.GetEntry(i.Id + ".bin").Open()))
            while (o.Position < i.Size)
            {
                int n = r.ReadInt32();
                o.Write(r.ReadBytes(n), 0, n);
                old.Position = r.ReadInt32();
                for (int left = r.ReadInt32(), k; left > 0; left -= k)
                {
                    k = old.Read(buf, 0, Math.Min(left, buf.Length));
                    if (k == 0) throw new PatchError(string.Format(T.S("broken"), i.Path));
                    o.Write(buf, 0, k);
                }
            }
    }

    // Padrões como "Data\*.cm", sempre dentro da pasta do jogo.
    static void Remove(string dir, List<string> patterns)
    {
        foreach (var p in patterns)
        {
            string at = System.IO.Path.Combine(dir, System.IO.Path.GetDirectoryName(p));
            if (Directory.Exists(at)) foreach (var f in Directory.GetFiles(at, System.IO.Path.GetFileName(p))) { Writable(f); File.Delete(f); }
        }
    }

    static void Room(string dir, List<Item> items)
    {
        long need = 64 << 20;
        foreach (var i in items) { string f = System.IO.Path.Combine(dir, i.Path); need += i.Size + (File.Exists(f) ? new FileInfo(f).Length : 0); }
        long free;
        try { free = new DriveInfo(System.IO.Path.GetPathRoot(System.IO.Path.GetFullPath(dir))).AvailableFreeSpace; } catch (ArgumentException) { return; }   // pasta de rede
        if (free < need) throw new PatchError(string.Format(T.S("space"), (need >> 20) + 1));
    }

    public static void Install(string game, string dir, Action<int, int> step)
    {
        var items = Of(game);
        string keep = System.IO.Path.Combine(dir, Backup), tmp = System.IO.Path.Combine(dir, "_mod_new");
        Free(dir, items.ConvertAll(i => i.Path));
        Room(dir, items);
        if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
        try
        {
            // 1. prepara tudo ao lado, partindo sempre do arquivo original; nada do jogo muda se algo falhar aqui
            int k = 0;
            foreach (var i in items)
            {
                string live = System.IO.Path.Combine(dir, i.Path), kept = System.IO.Path.Combine(keep, i.Path), made = System.IO.Path.Combine(tmp, i.Path);
                string from = null;
                if (i.Source != null)
                {
                    // cópia de um original com outro nome (SDL2_orig.dll): sai do próprio jogo, não do instalador
                    string old = items.Find(x => x.Path == i.Source).Old, a = System.IO.Path.Combine(dir, i.Source), b = System.IO.Path.Combine(keep, i.Source);
                    from = Hash(a) == old ? a : Hash(b) == old ? b : null;
                    if (from == null) throw new PatchError(string.Format(T.S("unknown"), i.Source));
                }
                if (i.Old != "-")
                {
                    from = Hash(live) == i.Old ? live : Hash(kept) == i.Old ? kept : null;
                    if (from == null) throw new PatchError(string.Format(T.S("unknown"), i.Path));
                    if (from == live)
                    {
                        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(kept));
                        Writable(kept);
                        File.Copy(live, kept, true);
                    }
                }
                else if (File.Exists(live) && !File.Exists(kept) && !Known(keep, i.Path))
                {
                    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(kept));
                    File.Copy(live, kept);              // já havia um arquivo de outra pessoa com esse nome: volta na desinstalação
                }
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(made));
                Build(i, from, made);
                if (Hash(made) != i.New) throw new PatchError(string.Format(T.S("broken"), i.Path));
                step(++k, items.Count * 2);
            }
            // 2. troca
            Free(dir, items.ConvertAll(i => i.Path));
            Directory.CreateDirectory(keep);
            string list = System.IO.Path.Combine(keep, "installed.txt");
            var lines = items.ConvertAll(i => i.Path + "\t" + i.New);
            if (File.Exists(list))              // o que uma versão anterior mudou e esta não muda também volta na desinstalação
                lines.AddRange(Array.FindAll(File.ReadAllLines(list), l => !items.Exists(i => l.StartsWith(i.Path + "\t"))));
            Writable(list);
            File.WriteAllLines(list, lines);
            foreach (var i in items)
            {
                string live = System.IO.Path.Combine(dir, i.Path);
                if (File.Exists(live)) { File.SetAttributes(live, FileAttributes.Normal); File.Delete(live); }
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(live));   // pasta que só o mod tem
                File.Move(System.IO.Path.Combine(tmp, i.Path), live);
                step(++k, items.Count * 2);
            }
            Remove(dir, Get(game).Clean);
        }
        finally { if (Directory.Exists(tmp)) Directory.Delete(tmp, true); }
    }

    static bool Known(string keep, string path)
    {
        string list = System.IO.Path.Combine(keep, "installed.txt");
        return File.Exists(list) && Array.Exists(File.ReadAllLines(list), l => l.StartsWith(path + "\t"));
    }

    public static void Uninstall(string game, string dir, Action<int, int> step)
    {
        string keep = System.IO.Path.Combine(dir, Backup), list = System.IO.Path.Combine(keep, "installed.txt");
        if (!File.Exists(list)) throw new PatchError(T.S("nobackup"));
        var lines = File.ReadAllLines(list);
        int k = 0;
        Free(dir, Array.ConvertAll(lines, l => l.Split('\t')[0]));
        foreach (var l in lines)
        {
            var f = l.Split('\t');
            string live = System.IO.Path.Combine(dir, f[0]), kept = System.IO.Path.Combine(keep, f[0]);
            string now = Hash(live);
            if (now != "-" && now != f[1] && now != Hash(kept))        // a pessoa mexeu depois: a versão dela fica guardada
            {
                string mine = System.IO.Path.Combine(dir, Changed, f[0]);
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(mine));
                Writable(mine);
                File.Copy(live, mine, true);
            }
            if (File.Exists(kept)) { Writable(live); File.Copy(kept, live, true); }
            else if (now == f[1]) { Writable(live); File.Delete(live); }
            step(++k, lines.Length);
        }
        Remove(dir, Get(game).Clean);
        Remove(dir, Get(game).Made);
        foreach (var f in Directory.GetFiles(keep, "*", SearchOption.AllDirectories))
        {
            Writable(f);
            if (f != list) File.Delete(f);         // a lista sai por último: se parar no meio, é só desinstalar de novo
        }
        Directory.Delete(keep, true);
    }

    public static string Find(string game)
    {
        if (Get(game).Steam == "") return "";
        string sub = @"steamapps\common\" + Get(game).Steam;
        var roots = new List<string>();
        foreach (var key in new[] { @"HKEY_CURRENT_USER\Software\Valve\Steam|SteamPath", @"HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\Valve\Steam|InstallPath" })
        {
            var p = Microsoft.Win32.Registry.GetValue(key.Split('|')[0], key.Split('|')[1], null) as string;
            if (p != null) roots.Add(p.Replace('/', '\\'));
        }
        foreach (var root in roots.ToArray())
        {
            string vdf = System.IO.Path.Combine(root, @"steamapps\libraryfolders.vdf");
            if (File.Exists(vdf))
                foreach (Match m in Regex.Matches(File.ReadAllText(vdf), "\"path\"\\s+\"([^\"]+)\""))
                    roots.Add(m.Groups[1].Value.Replace(@"\\", @"\"));
        }
        foreach (var root in roots)
            if (IsGame(game, System.IO.Path.Combine(root, sub))) return System.IO.Path.Combine(root, sub);
        return "";
    }
}

static class T
{
    static string code = "pt";
    public static bool Pt = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == code;
    public static void Put(string k, string en, string pt) { t[k] = new[] { en, pt }; }
    public static void Second(string c, string name) { code = c; Pt = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == c; t["lang"][0] = name; }
    static readonly Dictionary<string, string[]> t = new Dictionary<string, string[]> {
        { "title", new[] { "Game mod", "Mod do jogo" } },
        { "intro", new[] { "Choose what to install. Your original files are backed up and can be restored at any time. Saves are never touched.",
                           "Escolha o que instalar. Os arquivos originais ficam guardados e podem voltar a qualquer momento. Os saves nunca são alterados." } },
        { "browse", new[] { "Folder...", "Pasta..." } },
        { "install", new[] { "Install / Update", "Instalar / Atualizar" } },
        { "uninstall", new[] { "Uninstall", "Desinstalar" } },
        { "missing", new[] { "Not found: choose the folder that has {0}", "Não encontrado: escolha a pasta que tem o {0}" } },
        { "original", new[] { "Original game", "Jogo original" } },
        { "installed", new[] { "Installed", "Instalado" } },
        { "other", new[] { "Other version installed, or modified files", "Outra versão instalada, ou arquivos modificados" } },
        { "checking", new[] { "Checking...", "Conferindo..." } },
        { "working", new[] { "Working...", "Trabalhando..." } },
        { "done", new[] { "All done!", "Tudo pronto!" } },
        { "none", new[] { "Select at least one game that was found.", "Marque ao menos um jogo encontrado." } },
        { "unknown", new[] { "The file {0} is not a version this installer knows. Restore the original game files (on Steam: \"Verify integrity of game files\") and try again. Nothing was changed.",
                             "O arquivo {0} não é de uma versão conhecida. Volte aos arquivos originais do jogo (na Steam: \"Verificar integridade dos arquivos\") e tente de novo. Nada foi alterado." } },
        { "locked", new[] { "The file {0} is in use. Close the game and try again. Nothing was changed.",
                            "O arquivo {0} está em uso. Feche o jogo e tente de novo. Nada foi alterado." } },
        { "broken", new[] { "The file {0} did not come out as expected. Nothing was changed.", "O arquivo {0} não saiu como esperado. Nada foi alterado." } },
        { "space", new[] { "Not enough free space on this drive: {0} MB needed. Nothing was changed.", "Falta espaço neste disco: são precisos {0} MB. Nada foi alterado." } },
        { "nobackup", new[] { "There is no backup in this folder: it is not installed here.", "Não há cópia de segurança nesta pasta: não está instalado aqui." } },
        { "error", new[] { "Could not finish: {0}\n\nClose the game and try again.", "Não foi possível terminar: {0}\n\nFeche o jogo e tente de novo." } },
        { "lang", new[] { "Português", "English" } } };
    public static string S(string k) { return t[k][Pt ? 1 : 0]; }
}

class Row
{
    public string Game, Name, Exe;
    public CheckBox Box = new CheckBox { AutoSize = false, Font = new Font("Segoe UI Semibold", 10f) };
    public TextBox Dir = new TextBox { ReadOnly = true, TabStop = false };
    public Button Pick = new Button();
    public Label State = new Label { ForeColor = Color.DimGray };
    public string Status = "";
}

class Window : Form
{
    readonly Row[] rows = Patch.Games.ConvertAll(g => new Row { Game = g.Id, Name = g.Name, Exe = g.Exe }).ToArray();
    readonly Label intro = new Label();
    readonly Button install = new Button(), uninstall = new Button(), lang = new Button();
    readonly ProgressBar bar = new ProgressBar();
    readonly Label foot = new Label();
    bool busy;
    float scale;

    public Window()
    {
        using (var g = CreateGraphics()) scale = g.DpiX / 96;      // medidas para 96 dpi; o ajuste automático dobra os rótulos
        AutoScaleMode = AutoScaleMode.None;
        Font = new Font("Segoe UI", 9f);
        int end = 70 + 96 * rows.Length;
        ClientSize = new Size(N(560), N(end + 104));
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Put(intro, 16, 14, 528, 40);
        int y = 62;
        foreach (var row in rows)
        {
            var r = row;
            Put(r.Box, 16, y, 528, 24);
            Put(r.Dir, 34, y + 28, 400, 24);
            Put(r.Pick, 442, y + 27, 102, 26);
            Put(r.State, 34, y + 58, 510, 20);
            r.Pick.Click += delegate { Pick(r); };
            r.Dir.Text = Patch.Find(r.Game);
            y += 96;
        }
        Put(bar, 16, end, 528, 16);
        Put(foot, 16, end + 22, 528, 20);
        Put(lang, 16, end + 60, 110, 30);
        Put(uninstall, 262, end + 60, 130, 30);
        Put(install, 400, end + 60, 144, 30);
        AcceptButton = install;
        install.Click += delegate { Run(true); };
        uninstall.Click += delegate { Run(false); };
        lang.Click += delegate { T.Pt = !T.Pt; Words(); };
        FormClosing += (s, e) => e.Cancel = busy;       // fechar no meio da troca deixaria o jogo pela metade
        Words();
        Shown += delegate { foreach (var r in rows) Check(r); };
    }

    int N(int v) { return (int)Math.Round(v * scale); }

    void Put(Control c, int x, int y, int w, int h) { c.SetBounds(N(x), N(y), N(w), N(h)); Controls.Add(c); }

    void Words()
    {
        Text = T.S("title");
        intro.Text = T.S("intro");
        install.Text = T.S("install");
        uninstall.Text = T.S("uninstall");
        lang.Text = T.S("lang");
        foreach (var r in rows)
        {
            r.Box.Text = r.Name;
            r.Pick.Text = T.S("browse");
            r.State.Text = r.Status == "" ? "" : string.Format(T.S(r.Status), r.Exe);
        }
    }

    void Set(Row r, string status) { r.Status = status; r.Box.Enabled = status != "missing"; if (status == "missing") r.Box.Checked = false; Words(); }

    void Check(Row r)
    {
        if (!Patch.IsGame(r.Game, r.Dir.Text)) { Set(r, "missing"); return; }
        r.Box.Checked = true;
        Set(r, "checking");
        string dir = r.Dir.Text;
        ThreadPool.QueueUserWorkItem(delegate
        {
            string s;
            try { lock (rows) s = Patch.Status(r.Game, dir); } catch (Exception) { s = "other"; }
            BeginInvoke((Action)delegate { Set(r, s); });
        });
    }

    void Pick(Row r)
    {
        using (var d = new FolderBrowserDialog { Description = r.Name + " (" + r.Exe + ")", SelectedPath = r.Dir.Text, ShowNewFolderButton = false })
            if (d.ShowDialog(this) == DialogResult.OK) { r.Dir.Text = d.SelectedPath; Check(r); }
    }

    void Run(bool on)
    {
        var todo = Array.FindAll(rows, r => r.Box.Checked);
        if (todo.Length == 0) { MessageBox.Show(this, T.S("none"), Text); return; }
        Busy(true);
        var dirs = Array.ConvertAll(todo, r => r.Dir.Text);
        ThreadPool.QueueUserWorkItem(delegate
        {
            // um jogo que falha não impede o outro, e a mensagem diz de qual é o "nada foi alterado"
            var errors = new List<string>();
            lock (rows)
                for (int i = 0; i < todo.Length; i++)
                {
                    int n = i;
                    Action<int, int> step = (a, b) => BeginInvoke((Action)delegate { bar.Value = (n * 100 + a * 100 / b) / todo.Length; });
                    try { if (on) Patch.Install(todo[i].Game, dirs[i], step); else Patch.Uninstall(todo[i].Game, dirs[i], step); }
                    catch (PatchError e) { errors.Add(todo[i].Name + "\n" + e.Message); }
                    catch (Exception e) { errors.Add(todo[i].Name + "\n" + string.Format(T.S("error"), e.Message)); }
                }
            string error = errors.Count == 0 ? null : string.Join("\n\n", errors.ToArray());
            BeginInvoke((Action)delegate
            {
                Busy(false);
                foot.Text = error == null ? T.S("done") : "";
                if (error != null) MessageBox.Show(this, error, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                foreach (var r in rows) Check(r);
            });
        });
    }

    void Busy(bool on)
    {
        busy = on;
        install.Enabled = uninstall.Enabled = lang.Enabled = !on;
        foreach (var r in rows) r.Pick.Enabled = !on;
        foot.Text = on ? T.S("working") : "";
        bar.Value = 0;
    }

    [STAThread]
    static int Main(string[] a)
    {
        if (a.Length == 3)
            try
            {
                System.Runtime.CompilerServices.RuntimeHelpers.RunClassConstructor(typeof(Patch).TypeHandle);
                string log = Patch.IsGame(a[1], a[2]) ? "" : "missing";
                if (log == "")
                {
                    int stop;                       // só para o teste: morrer no passo N, como numa queda de energia
                    int.TryParse(Environment.GetEnvironmentVariable("SETUP_STOP_AT"), out stop);
                    Action<int, int> step = (x, y) => { if (x == stop) System.Diagnostics.Process.GetCurrentProcess().Kill(); };
                    if (a[0] == "install") Patch.Install(a[1], a[2], step);
                    if (a[0] == "uninstall") Patch.Uninstall(a[1], a[2], step);
                    log = Patch.Status(a[1], a[2]);
                }
                Console.WriteLine(log);
                return log == "missing" ? 2 : 0;
            }
            catch (Exception e) { Console.WriteLine(e.Message); return 1; }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new Window());
        return 0;
    }
}
