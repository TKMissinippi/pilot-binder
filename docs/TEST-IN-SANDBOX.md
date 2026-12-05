# Trying a test installer in Windows Sandbox

Windows Sandbox is a throwaway Windows desktop inside your own PC. Everything in it is deleted when you close it,
so you can try the Pilot Binder installer and the setup page without touching a server.

## 1. Turn Windows Sandbox on (once)

You need Windows 10 or 11 **Pro or Enterprise**, with virtualisation on (it usually is).

1. Start menu: type **Turn Windows features on or off** and open it.
2. Tick **Windows Sandbox**, press OK, and restart when asked.

## 2. Start it with the installer inside

1. Download `PilotBinder-Setup-<version>.exe` from the release into a folder, for example `C:\PBTest`.
2. In the same folder, save this as `pilot-binder.wsb` (Notepad, "Save as type: All files"):

   ```xml
   <Configuration>
     <MappedFolders>
       <MappedFolder><HostFolder>C:\PBTest</HostFolder><ReadOnly>true</ReadOnly></MappedFolder>
     </MappedFolders>
     <MemoryInMB>4096</MemoryInMB>
   </Configuration>
   ```

   To prove it needs nothing from the internet, add `<Networking>Disable</Networking>` before `</Configuration>`
   (then skip the Microsoft 365 step in the setup).
3. Double-click `pilot-binder.wsb`. A Sandbox window opens with the folder on its desktop (`PBTest`).

## 3. Install and set up

1. In the Sandbox, open `PBTest` and run `PilotBinder-Setup-<version>.exe`. Windows warns about an unknown publisher
   until the installer is code-signed: **More info > Run anyway**.
2. Keep the folder (`C:\PilotBinder`, as the Sandbox has no D: drive) and port 8443.
3. The last page shows a **setup code** and opens the setup page in Edge. The certificate warning is expected
   (a temporary certificate): **Advanced > Continue**.
4. Walk through the setup. For a quick try: pick **Not now** for Microsoft 365, email and outside access; for
   backups, any folder such as `C:\PBBackups` works. Download the master key when asked (it only matters in a test).
5. Sign in as the admin you made, with an authenticator app. Admin tools > **Server health** shows what is ready.

Try an upgrade by running a newer installer over it, and uninstall from Settings > Apps.

Closing the Sandbox window deletes everything in it.
