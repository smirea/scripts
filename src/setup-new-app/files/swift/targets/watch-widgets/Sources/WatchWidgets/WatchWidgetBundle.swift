import SwiftUI
import WidgetKit

@main
struct WatchWidgetBundle: WidgetBundle {
    var body: some Widget {
        StatusComplication()
    }
}

struct StatusComplication: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "Status", provider: StatusProvider()) { entry in
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "swift")
            }
            .widgetLabel {
                Text(entry.date, style: .time)
            }
            .containerBackground(.clear, for: .widget)
        }
        .configurationDisplayName("Status")
        .description("Shows when the complication last refreshed.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner])
    }
}

struct StatusEntry: TimelineEntry {
    let date: Date
}

struct StatusProvider: TimelineProvider {
    func placeholder(in context: Context) -> StatusEntry {
        StatusEntry(date: .now)
    }

    func getSnapshot(in context: Context, completion: @escaping (StatusEntry) -> Void) {
        completion(StatusEntry(date: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<StatusEntry>) -> Void) {
        completion(Timeline(entries: [StatusEntry(date: .now)], policy: .after(.now.addingTimeInterval(15 * 60))))
    }
}
