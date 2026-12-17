import SwiftUI

func sevColor(_ sev: String) -> Color {
  switch sev {
  case "offline", "critical": return .red
  case "warn": return .orange
  case "ok": return .green
  default: return .gray
  }
}

struct ServerListView: View {
  @EnvironmentObject var store: WatchStore

  var body: some View {
    Group {
      if let snap = store.snapshot {
        List {
          Section {
            HStack {
              Image(systemName: snap.problems > 0 ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(snap.problems > 0 ? .red : .green)
              Text(snap.problems > 0 ? snap.labels.problems : snap.labels.allGood)
                .font(.headline)
            }
          }
          if snap.rows.isEmpty {
            Text(snap.labels.empty).foregroundStyle(.secondary)
          }
          ForEach(snap.rows) { row in
            NavigationLink(value: row) {
              HStack(spacing: 8) {
                Circle().fill(sevColor(row.sev)).frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                  Text(row.name).font(.body).lineLimit(1)
                  if !row.text.isEmpty {
                    Text(row.text).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                  }
                }
              }
            }
          }
          Section {
            Button {
              store.requestRefresh()
            } label: {
              HStack {
                Text(snap.labels.refresh)
                if store.refreshing { Spacer(); ProgressView() }
              }
            }
            if snap.updatedAt > 0 {
              Text("\(snap.labels.updated) \(Date(timeIntervalSince1970: snap.updatedAt / 1000), style: .relative)")
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
          }
        }
        .navigationTitle(snap.labels.title)
        .navigationDestination(for: WatchSnapshot.Row.self) { row in
          ServerDetailView(row: row, labels: snap.labels)
        }
      } else {
        VStack(spacing: 8) {
          Image(systemName: "iphone").font(.title2)
          Text("ServerMonitor").font(.headline)
          Text(
            Locale.preferredLanguages.first?.hasPrefix("ru") == true
              ? "Откройте приложение на iPhone" : "Open the app on your iPhone"
          )
          .font(.caption)
          .multilineTextAlignment(.center)
          .foregroundStyle(.secondary)
        }
        .onAppear { store.requestRefresh() }
      }
    }
  }
}

struct ServerDetailView: View {
  let row: WatchSnapshot.Row
  let labels: WatchSnapshot.Labels

  var body: some View {
    List {
      Section {
        HStack {
          Circle().fill(sevColor(row.sev)).frame(width: 10, height: 10)
          Text(labels.state[row.sev] ?? row.sev).font(.headline)
        }
        if !row.text.isEmpty { Text(row.text) }
        if !row.host.isEmpty {
          Text(row.host).font(.caption2).foregroundStyle(.secondary)
        }
      }
      Section(labels.alerts) {
        if row.alerts.isEmpty {
          Text(labels.noAlerts).foregroundStyle(.secondary)
        }
        ForEach(row.alerts, id: \.self) { a in
          Text(a).font(.caption)
        }
      }
    }
    .navigationTitle(row.name)
  }
}
