// Reads or writes the macOS pasteboard exactly as the app will (NSPasteboard, not a web paste event).
//   swift pasteboard.swift dump <outdir>   writes every type currently on the clipboard to <outdir>, plus types.txt
//   swift pasteboard.swift write <file.html>  puts that file on the clipboard as public.html (copy-back test)
import AppKit
let a = CommandLine.arguments
guard a.count >= 3 else { print("usage: dump <outdir> | write <file.html>"); exit(2) }
let pb = NSPasteboard.general
if a[1] == "dump" {
    let dir = URL(fileURLWithPath: a[2]); try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var list = ""
    for t in pb.types ?? [] {
        let d = pb.data(forType: t); list += "\(t.rawValue)\t\(d?.count ?? 0) bytes\n"
        if let d { try d.write(to: dir.appendingPathComponent(t.rawValue.replacingOccurrences(of: "/", with: "_") + ".bin")) }
    }
    try list.write(to: dir.appendingPathComponent("types.txt"), atomically: true, encoding: .utf8)
    print(list.isEmpty ? "clipboard is empty" : list)
} else if a[1] == "write" {
    let html = try String(contentsOfFile: a[2], encoding: .utf8)
    pb.clearContents(); pb.setString(html, forType: .html)
    print("wrote public.html (\(html.utf8.count) bytes)")
}
