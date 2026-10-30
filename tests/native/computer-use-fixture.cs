using System;
using System.Drawing;
using System.Windows.Forms;
public class WheelPanel : Panel {
    public Label Report;
    public WheelPanel() { SetStyle(ControlStyles.Selectable,true); TabStop=true; }
    protected override void OnMouseDown(MouseEventArgs e) { Focus(); base.OnMouseDown(e); }
    protected override void OnMouseWheel(MouseEventArgs e) { Report.Text="Wheel received"; base.OnMouseWheel(e); }
}
public static class ComputerUseFixture {
    [STAThread] public static void Main() {
        Application.EnableVisualStyles();
        var form=new Form { Text="Model Loom Computer Use Test", Width=720, Height=700, StartPosition=FormStartPosition.Manual, Location=new Point(80,80) };
        var input=new TextBox { Name="TestInput", AccessibleName="Computer Use text", Multiline=true, Left=30, Top=30, Width=580, Height=90 };
        var report=new Label { Name="Report", Text="Applied 0", Left=30, Top=170, Width=580, Height=25 };
        var button=new Button { Name="Apply", Text="Apply test", Left=30, Top=130, Width=150, Height=30 };
        int applied=0; button.Click += delegate { report.Text="Applied "+(++applied); };
        var check=new CheckBox { Name="TestToggle", Text="Test toggle", Left=220, Top=135, Width=200 };
        check.CheckedChanged += delegate { report.Text=check.Checked?"Toggle on":"Toggle off"; };
        var panel=new WheelPanel { Name="ScrollPanel", AccessibleName="Scroll test", Left=30, Top=220, Width=580, Height=320, AutoScroll=true, BackColor=Color.AliceBlue, Report=report };
        for(int i=0;i<20;i++) panel.Controls.Add(new Label { Text="Scrollable row "+i, Left=20, Top=20+i*45, Width=400, Height=30 });
        form.Controls.AddRange(new Control[] { input,button,check,report,panel });
        form.Shown += delegate { form.Activate(); input.Focus(); };
        Application.Run(form);
    }
}
