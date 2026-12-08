using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Windows-only private helper. Stdin is a lifetime lease from the MCP service,
// not the managed command's input. The target launcher and its descendants never own the job handle.
internal static class WinJobGuardian {
    const uint KILL_ON_JOB_CLOSE = 0x2000, INITIALIZE_EXTENDED = 0x80000, NO_WINDOW = 0x08000000;
    const int JOB_EXTENDED_LIMITS = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public ulong RdOps, WrOps, OtherOps, RdBytes, WrBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupInfoEx {
        public uint Size;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public ushort ShowWindow, Reserved2Size;
        public IntPtr Reserved2, Stdin, Stdout, Stderr, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ChildInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [DllImport("kernel32", EntryPoint="CreateJobObjectW", SetLastError=true)]
    static extern IntPtr CreateJob(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, UIntPtr bytes, IntPtr previous, IntPtr actualSize);
    [DllImport("kernel32")]
    static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", EntryPoint="CreateProcessW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string executable, StringBuilder argv, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ChildInfo child);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32")]
    static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32", SetLastError=true)]
    static extern bool DuplicateHandle(IntPtr srcProcess, IntPtr srcHandle, IntPtr dstProcess, out IntPtr duplicate, uint access, bool inherit, uint options);
    [DllImport("kernel32", EntryPoint="CreateFileW", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr attributes, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32", SetLastError=true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint milliseconds);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr handle);

    static bool Valid(IntPtr handle) { return handle != IntPtr.Zero && handle != new IntPtr(-1); }
    static void Close(IntPtr handle) { if (Valid(handle)) CloseHandle(handle); }
    static void Check(bool ok, string stage) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), stage);
    }
    static IntPtr Duplicate(IntPtr handle) {
        IntPtr copy, self=GetCurrentProcess();
        Check(DuplicateHandle(self,handle,self,out copy,0,true,2),"duplicate stream");
        return copy;
    }
    static string Quoted(string text) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in text) {
            if (c == '\\') { slashes += 1; continue; }
            result.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
            result.Append(c);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }
    public static int Main(string[] args) {
        IntPtr job=IntPtr.Zero, attrs=IntPtr.Zero, jobArg=IntPtr.Zero, streams=IntPtr.Zero;
        IntPtr nul=IntPtr.Zero, input=IntPtr.Zero, output=IntPtr.Zero, error=IntPtr.Zero;
        bool attrsInitialized=false;
        ChildInfo child=new ChildInfo();
        try {
            if (args.Length < 1 || !Path.IsPathRooted(args[0])) return 125;
            job=CreateJob(IntPtr.Zero,IntPtr.Zero);
            Check(Valid(job),"create job");
            var limits=new ExtendedLimits();
            limits.BasicLimitInformation.LimitFlags=KILL_ON_JOB_CLOSE;
            Check(SetInformationJobObject(job,JOB_EXTENDED_LIMITS,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimits))),"configure job");
            var attrBytes=IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,2,0,ref attrBytes);
            Check(attrBytes != IntPtr.Zero,"size process attributes");
            attrs=Marshal.AllocHGlobal(attrBytes);
            Check(InitializeProcThreadAttributeList(attrs,2,0,ref attrBytes),"initialize process attributes");
            attrsInitialized=true;
            jobArg=Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobArg,job);
            // PROC_THREAD_ATTRIBUTE_JOB_LIST attaches atomically before launcher user code can run.
            Check(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x0002000D),jobArg,(UIntPtr)IntPtr.Size,IntPtr.Zero,IntPtr.Zero),"configure job membership");
            nul=CreateFile("NUL",0x80000000,3,IntPtr.Zero,3,0,IntPtr.Zero);
            Check(Valid(nul),"open NUL input");
            input=Duplicate(nul);
            output=Duplicate(GetStdHandle(-11));
            error=Duplicate(GetStdHandle(-12));
            streams=Marshal.AllocHGlobal(IntPtr.Size*3);
            Marshal.WriteIntPtr(streams,0,input);
            Marshal.WriteIntPtr(streams,IntPtr.Size,output);
            Marshal.WriteIntPtr(streams,IntPtr.Size*2,error);
            // PROC_THREAD_ATTRIBUTE_HANDLE_LIST: only stdio, never the job or control pipe.
            Check(UpdateProcThreadAttribute(attrs,0,new IntPtr(0x00020002),streams,(UIntPtr)(IntPtr.Size*3),IntPtr.Zero,IntPtr.Zero),"configure stream inheritance");
            var startup=new StartupInfoEx { Size=(uint)Marshal.SizeOf(typeof(StartupInfoEx)), Flags=0x100,
                Stdin=input, Stdout=output, Stderr=error, Attributes=attrs };
            var line=new StringBuilder();
            foreach (string arg in args) {
                if (line.Length > 0) line.Append(' ');
                line.Append(Quoted(arg));
            }
            // The background reader returns only when the service explicitly closes its
            // lease or exits, including forced termination. The OS-owned job is cleaned in either case.
            using (var leaseLost=new ManualResetEvent(false)) {
                var monitor=new Thread(delegate() {
                    try { using (var lease=Console.OpenStandardInput()) while (lease.ReadByte() >= 0) {} }
                    catch (IOException) {}
                    finally { try { leaseLost.Set(); } catch (ObjectDisposedException) {} }
                });
                monitor.IsBackground=true;
                monitor.Start();
                if (leaseLost.WaitOne(0)) return 1;
                Check(CreateProcess(args[0],line,IntPtr.Zero,IntPtr.Zero,true,INITIALIZE_EXTENDED|NO_WINDOW,IntPtr.Zero,null,ref startup,out child),"start owned launcher");
                var signaled=WaitForMultipleObjects(2,new[] { leaseLost.SafeWaitHandle.DangerousGetHandle(),child.Process },false,uint.MaxValue);
                if (signaled==0) return 1;
                Check(signaled==1,"wait for owned launcher");
                uint code;
                Check(GetExitCodeProcess(child.Process,out code),"read owned launcher exit");
                return unchecked((int)code);
            }
        } catch (Win32Exception failure) {
            Console.Error.WriteLine("Windows managed launcher failed at {0} (Win32 {1}).",failure.Message,failure.NativeErrorCode);
            return 125;
        } finally {
            Close(job); // Kernel terminates any descendants still left after the main command exits.
            Close(child.Process); Close(child.Thread);
            Close(nul); Close(input); Close(output); Close(error);
            if (attrsInitialized) DeleteProcThreadAttributeList(attrs);
            Marshal.FreeHGlobal(attrs); Marshal.FreeHGlobal(jobArg); Marshal.FreeHGlobal(streams);
        }
    }
}
