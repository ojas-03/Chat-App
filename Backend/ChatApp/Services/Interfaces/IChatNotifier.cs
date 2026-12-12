using ChatApp.Models.DTOs;

namespace ChatApp.Services.Interfaces;

/// <summary>Real-time push to connected clients. Delivery is best effort: failures are logged, never thrown.</summary>
public interface IChatNotifier
{
    Task MessageCreatedAsync(MessageResponse message);
    Task IdentityKeyChangedAsync(Guid userId, IReadOnlyCollection<Guid> recipients);
}
