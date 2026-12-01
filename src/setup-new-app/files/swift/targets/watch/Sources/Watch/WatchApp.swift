import SwiftUI

@main
struct WatchApp: App {
    var body: some Scene {
        WindowGroup {
            VStack(spacing: 8) {
                Image(systemName: "applewatch")
                    .font(.title)
                    .foregroundStyle(.orange)
                Text("Hello!")
            }
        }
    }
}
