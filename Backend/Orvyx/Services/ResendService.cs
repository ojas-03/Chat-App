using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Models.Entities;
using Orvyx.Repositories.Interfaces;
using Orvyx.Services.Interfaces;

namespace Orvyx.Services;

public sealed class ResendService(
    IResendRequestRepository requests,
    IUnitOfWork unitOfWork,
    IChatNotifier notifier,
    TimeProvider timeProvider) : IResendService
{
    public async Task RequestAsync(
        Guid requesterId, IReadOnlyList<Guid> messageIds, CancellationToken cancellationToken)
    {
        var ids = messageIds.Distinct().ToList();
        if (ids.Count == 0 || ids.Count > ValidationLimits.MaxResendBatchSize)
        {
            throw new BadRequestException(
                $"Send between 1 and {ValidationLimits.MaxResendBatchSize} message ids.");
        }

        var messages = await requests.GetMessagePartiesAsync(ids, cancellationToken);
        if (messages.Count != ids.Count || messages.Any(m => m.ReceiverId != requesterId))
            throw new BadRequestException("You can only request messages you received.");

        var existing = (await requests.GetExistingIdsAsync(ids, cancellationToken)).ToHashSet();
        var added = messages.Where(m => !existing.Contains(m.Id)).ToList();
        if (added.Count == 0)
            return;

        var notBefore = timeProvider.GetUtcNow().UtcDateTime - ValidationLimits.ResendRequestLifetime;
        var open = await requests.CountOpenAsync(requesterId, notBefore, cancellationToken);
        if (open + added.Count > ValidationLimits.MaxOpenResendRequests)
            throw new TooManyResendRequestsException();

        foreach (var message in added)
        {
            requests.Add(new ResendRequest
            {
                MessageId = message.Id,
                RequesterId = requesterId,
                SenderId = message.SenderId,
            });
        }
        await unitOfWork.SaveChangesAsync(cancellationToken);

        await notifier.ResendRequestedAsync(added.Select(m => m.SenderId).Distinct().ToList());
    }

    public async Task<ResendRequestsResponse> GetAsync(Guid userId, CancellationToken cancellationToken)
    {
        var notBefore = timeProvider.GetUtcNow().UtcDateTime - ValidationLimits.ResendRequestLifetime;
        var toFulfil = await requests.GetToFulfilAsync(
            userId, notBefore, ValidationLimits.MaxOpenResendRequests, cancellationToken);
        var unavailable = await requests.GetUnavailableAsync(
            userId, notBefore, ValidationLimits.MaxOpenResendRequests, cancellationToken);

        return new ResendRequestsResponse(
            toFulfil.Select(r => new ResendRequestDto(r.MessageId, r.RequesterId)).ToList(), unavailable);
    }

    public async Task MarkUnavailableAsync(Guid senderId, Guid messageId, CancellationToken cancellationToken)
    {
        var request = await requests.FindAsync(messageId, cancellationToken);
        if (request is null || request.SenderId != senderId)
            throw new NotFoundException("Resend request not found.");

        request.UnavailableAt ??= timeProvider.GetUtcNow().UtcDateTime;
        await unitOfWork.SaveChangesAsync(cancellationToken);
    }

    public async Task DeleteAsync(Guid userId, Guid messageId, CancellationToken cancellationToken)
    {
        var request = await requests.FindAsync(messageId, cancellationToken);
        if (request is null || (request.SenderId != userId && request.RequesterId != userId))
            throw new NotFoundException("Resend request not found.");

        requests.Remove(request);
        await unitOfWork.SaveChangesAsync(cancellationToken);
    }
}
