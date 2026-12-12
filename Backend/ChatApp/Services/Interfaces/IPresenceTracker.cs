namespace ChatApp.Services.Interfaces;

/// <summary>
/// Tracks which users have at least one open hub connection. The in-memory implementation only
/// works for a single server instance; a multi-instance deployment needs a shared store (Redis).
/// </summary>
public interface IPresenceTracker
{
    /// <summary>Returns true when this is the user's first connection (they just came online).</summary>
    Task<bool> TrackConnectionAsync(Guid userId, string connectionId);

    /// <summary>Returns true when this was the user's last connection (they just went offline).</summary>
    Task<bool> UntrackConnectionAsync(Guid userId, string connectionId);

    Task<IReadOnlyList<Guid>> GetOnlineAsync(IEnumerable<Guid> userIds);
}
