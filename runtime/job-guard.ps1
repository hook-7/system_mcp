param([Parameter(Mandatory=$true)][int]$OwnerPid)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OwnedJob {
  [StructLayout(LayoutKind.Sequential)] struct BASIC { public long PerProcess, PerJob; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct IO { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED { public BASIC Basic; public IO Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attr, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr info, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  public static IntPtr Attach(int pid) {
    IntPtr job=CreateJobObject(IntPtr.Zero,null);
    if(job==IntPtr.Zero) throw new InvalidOperationException("CreateJobObject failed");
    IntPtr data=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(EXTENDED)));
    IntPtr process=IntPtr.Zero;
    try {
      var info=new EXTENDED(); info.Basic.Flags=0x2000;
      Marshal.StructureToPtr(info,data,false);
      if(!SetInformationJobObject(job,9,data,(uint)Marshal.SizeOf(typeof(EXTENDED)))) throw new InvalidOperationException("SetInformationJobObject failed");
      process=OpenProcess(0x0101,false,pid);
      if(process==IntPtr.Zero || !AssignProcessToJobObject(job,process)) throw new InvalidOperationException("AssignProcessToJobObject failed");
      return job;
    } catch { CloseHandle(job); throw; }
    finally { Marshal.FreeHGlobal(data); if(process!=IntPtr.Zero) CloseHandle(process); }
  }
}
'@
$owner = Get-Process -Id $OwnerPid -ErrorAction Stop
$job = [OwnedJob]::Attach($OwnerPid)
try {
  [Console]::WriteLine('JOB_READY')
  $owner.WaitForExit()
} finally { [void][OwnedJob]::CloseHandle($job); $owner.Dispose() }
