using Orvyx.Models.DTOs;

namespace Orvyx.Services.Interfaces;

public interface IResendService
{
    /// <summary>Asks the senders to resend messages the caller received. Ids already requested are ignored.</summary>
    Task RequestAsync(Guid requesterId, IReadOnlyList<Guid> messageIds, CancellationToken cancellationToken);

    Task<ResendRequestsResponse> GetAsync(Guid userId, CancellationToken cancellationToken);

    /// <summary>The sender can no longer provide the message.</summary>
    Task MarkUnavailableAsync(Guid senderId, Guid messageId, CancellationToken cancellationToken);

    /// <summary>Removes a request (the sender fulfilled it, or the requester no longer needs it).</summary>
    Task DeleteAsync(Guid userId, Guid messageId, CancellationToken cancellationToken);
}
