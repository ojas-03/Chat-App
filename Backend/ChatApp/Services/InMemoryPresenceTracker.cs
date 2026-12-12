using ChatApp.Services.Interfaces;

namespace ChatApp.Services;

/// <summary>Single-instance presence store. Replace with a Redis-backed tracker before scaling out.</summary>
public sealed class InMemoryPresenceTracker : IPresenceTracker
{
    private readonly Dictionary<Guid, HashSet<string>> _connections = [];
    private readonly Lock _lock = new();

    public Task<bool> TrackConnectionAsync(Guid userId, string connectionId)
    {
        lock (_lock)
        {
            if (_connections.TryGetValue(userId, out var connections))
            {
                connections.Add(connectionId);
                return Task.FromResult(false);
            }

            _connections[userId] = [connectionId];
            return Task.FromResult(true);
        }
    }

    public Task<bool> UntrackConnectionAsync(Guid userId, string connectionId)
    {
        lock (_lock)
        {
            if (!_connections.TryGetValue(userId, out var connections) || !connections.Remove(connectionId))
                return Task.FromResult(false);

            if (connections.Count > 0)
                return Task.FromResult(false);

            _connections.Remove(userId);
            return Task.FromResult(true);
        }
    }

    public Task<IReadOnlyList<Guid>> GetOnlineAsync(IEnumerable<Guid> userIds)
    {
        lock (_lock)
        {
            IReadOnlyList<Guid> online = userIds.Distinct().Where(_connections.ContainsKey).ToList();
            return Task.FromResult(online);
        }
    }
}
