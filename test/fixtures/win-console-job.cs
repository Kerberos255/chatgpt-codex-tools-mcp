using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

internal static class ConsoleJobFixture {
  [StructLayout(LayoutKind.Sequential)] struct Startup {
    public uint Size;
    public IntPtr Reserved,Desktop,Title;
    public uint X,Y,XSize,YSize,XChars,YChars,Fill,Flags;
    public ushort Show,ReservedBytes;
    public IntPtr Reserved2,In,Out,Err;
  }
  [StructLayout(LayoutKind.Sequential)] struct Child { public IntPtr Process,Thread; public uint Pid,Tid; }
  delegate bool ControlHandler(uint code);
  [DllImport("kernel32",EntryPoint="CreateProcessW",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern bool Create(string file,StringBuilder args,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup start,out Child child);
  [DllImport("kernel32",SetLastError=true)] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32")] static extern bool FreeConsole();
  [DllImport("kernel32",SetLastError=true)] static extern bool SetConsoleCtrlHandler(ControlHandler handler,bool add);
  [DllImport("kernel32",SetLastError=true)] static extern bool GenerateConsoleCtrlEvent(uint ev,uint group);
  [DllImport("kernel32",SetLastError=true)] static extern bool TerminateProcess(IntPtr p,uint code);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr p,uint time);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr p,out uint code);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  static void Check(bool ok, string stage) {
    if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(),stage);
  }
  public static int Main(string[] args) {
    var input=Console.In;
    var output=Console.Out;
    var start=new Startup { Size=(uint)Marshal.SizeOf(typeof(Startup)), Flags=1, Show=0 };
    Child child;
    Check(Create(args[0],new StringBuilder("\""+args[0]+"\" \""+args[1]+"\""),IntPtr.Zero,IntPtr.Zero,false,0x10,IntPtr.Zero,null,ref start,out child),"create private hidden console");
    CloseHandle(child.Thread);
    try {
      output.WriteLine("service_pid="+child.Pid);
      if (input.ReadLine()=="break") {
        FreeConsole();
        Check(AttachConsole(child.Pid),"attach to only the test service's private console");
        ControlHandler ignore=delegate(uint code) { return code==1; };
        Check(SetConsoleCtrlHandler(ignore,true),"set test harness control handler");
        Check(GenerateConsoleCtrlEvent(1,0),"deliver native CTRL_BREAK");
        Check(WaitForSingleObject(child.Process,5000)==0,"wait for normal service exit");
        GC.KeepAlive(ignore);
      } else {
        Check(TerminateProcess(child.Process,91),"force terminate only the test service");
        Check(WaitForSingleObject(child.Process,5000)==0,"wait for forcibly terminated service");
      }
      uint codeOut; Check(GetExitCodeProcess(child.Process,out codeOut),"read service exit status");
      output.WriteLine("exit="+codeOut);
      return 0;
    } finally {
      if(WaitForSingleObject(child.Process,0)!=0) TerminateProcess(child.Process,92);
      CloseHandle(child.Process);
    }
  }
}
