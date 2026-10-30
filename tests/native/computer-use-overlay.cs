using System;
using System.Drawing;
using System.Windows.Forms;
// Stands in for Model Loom's session notice: a topmost, click-through, never-activated window over the whole
// screen, as Electron makes it (setIgnoreMouseEvents adds WS_EX_TRANSPARENT and WS_EX_LAYERED).
public class Overlay : Form {
    public Overlay() {
        FormBorderStyle=FormBorderStyle.None; ShowInTaskbar=false; TopMost=true; StartPosition=FormStartPosition.Manual;
        Bounds=SystemInformation.VirtualScreen; BackColor=Color.RoyalBlue; Opacity=0.15; Text="Model Loom Computer Use";
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams { get { var p=base.CreateParams; p.ExStyle|=0x20|0x80000|0x8|0x8000000|0x80; return p; } }
}
public static class ComputerUseOverlay { [STAThread] public static void Main() { Application.Run(new Overlay()); } }
