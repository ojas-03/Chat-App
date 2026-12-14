using Orvyx.Models.Entities;

namespace Orvyx.Repositories.Interfaces;

public sealed record MessageParties(Guid Id, Guid SenderId, Guid ReceiverId);

public interface IResendRequestRepository
{
    void Add(ResendRequest request);
    void Remove(ResendRequest request);

    Task<ResendRequest?> FindAsync(Guid messageId, CancellationToken cancellationToken);

    Task<IReadOnlyList<MessageParties>> GetMessagePartiesAsync(
        IReadOnlyCollection<Guid> messageIds, CancellationToken cancellationToken);

    /// <summary>Which of the message ids already have a request.</summary>
    Task<IReadOnlyList<Guid>> GetExistingIdsAsync(
        IReadOnlyCollection<Guid> messageIds, CancellationToken cancellationToken);

    /// <summary>The requester's requests that are neither unavailable nor created before <paramref name="notBefore"/>.</summary>
    Task<int> CountOpenAsync(Guid requesterId, DateTime notBefore, CancellationToken cancellationToken);

    /// <summary>Open requests for messages the user sent, oldest first.</summary>
    Task<IReadOnlyList<ResendRequest>> GetToFulfilAsync(
        Guid senderId, DateTime notBefore, int max, CancellationToken cancellationToken);

    /// <summary>Messages the user asked for that were marked unavailable or have expired.</summary>
    Task<IReadOnlyList<Guid>> GetUnavailableAsync(
        Guid requesterId, DateTime notBefore, int max, CancellationToken cancellationToken);
}
