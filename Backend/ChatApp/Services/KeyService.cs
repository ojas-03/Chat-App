using ChatApp.Common;
using ChatApp.Data.Configurations;
using ChatApp.Models.DTOs;
using ChatApp.Models.Entities;
using ChatApp.Repositories.Interfaces;
using ChatApp.Services.Interfaces;

namespace ChatApp.Services;

public sealed class KeyService(
    IPrekeyRepository prekeys,
    IUnitOfWork unitOfWork,
    IMessageService messageService,
    IChatNotifier notifier,
    TimeProvider timeProvider,
    ILogger<KeyService> logger) : IKeyService
{
    public async Task UploadBundleAsync(
        Guid userId, UploadPrekeyBundleRequest request, CancellationToken cancellationToken)
    {
        if (request.OneTimePrekeys.DistinctBy(k => k.KeyId).Count() != request.OneTimePrekeys.Count)
            throw new BadRequestException("One-time prekey ids must be unique.");

        var identityChanged = false;

        try
        {
            await unitOfWork.ExecuteInTransactionAsync(async ct =>
            {
                var bundle = await prekeys.GetBundleForUpdateAsync(userId, ct);

                if (bundle is null)
                {
                    bundle = new PrekeyBundle
                    {
                        Id = Guid.CreateVersion7(),
                        UserId = userId,
                        IdentityPublicKey = request.IdentityPublicKey,
                        SignedPrekey = request.SignedPrekey,
                        SignedPrekeySignature = request.SignedPrekeySignature,
                        SignedPrekeyId = request.SignedPrekeyId,
                    };
                    prekeys.AddBundle(bundle);
                }
                else
                {
                    identityChanged = bundle.IdentityPublicKey != request.IdentityPublicKey;

                    // Prekeys signed for the old identity are useless (and their ids will be reused
                    // by a reinstalled client), so a new identity starts from a clean slate.
                    if (identityChanged)
                        await prekeys.DeleteOneTimePrekeysAsync(bundle.Id, ct);

                    bundle.IdentityPublicKey = request.IdentityPublicKey;
                    bundle.SignedPrekey = request.SignedPrekey;
                    bundle.SignedPrekeySignature = request.SignedPrekeySignature;
                    bundle.SignedPrekeyId = request.SignedPrekeyId;
                }

                prekeys.AddOneTimePrekeys(request.OneTimePrekeys.Select(k => new OneTimePrekey
                {
                    Id = Guid.CreateVersion7(),
                    BundleId = bundle.Id,
                    KeyId = k.KeyId,
                    PublicKey = k.PublicKey,
                }));

                await unitOfWork.SaveChangesAsync(ct);
            }, cancellationToken);
        }
        catch (DuplicateKeyException ex) when (ex.ConstraintName == OneTimePrekeyConfiguration.UniqueKeyIdIndex)
        {
            throw new ConflictException("One or more one-time prekey ids have already been uploaded.", ex);
        }
        catch (DuplicateKeyException ex)
        {
            throw new ConflictException("The prekey bundle was modified concurrently. Please retry.", ex);
        }

        if (identityChanged)
        {
            logger.LogInformation("User {UserId} published a new identity key", userId);
            var partners = await messageService.GetConversationPartnerIdsAsync(userId, cancellationToken);
            await notifier.IdentityKeyChangedAsync(userId, partners.ToList());
        }
    }

    public async Task<PrekeyBundleResponse> FetchBundleAsync(Guid targetUserId, CancellationToken cancellationToken)
    {
        var bundle = await prekeys.GetBundleAsync(targetUserId, cancellationToken)
                     ?? throw new NotFoundException("No prekey bundle found for this user.");

        var oneTimePrekey = await prekeys.ConsumeOneTimePrekeyAsync(
            bundle.Id, timeProvider.GetUtcNow().UtcDateTime, cancellationToken);

        if (oneTimePrekey is null)
            logger.LogInformation("User {UserId} has no one-time prekeys left", targetUserId);

        return new PrekeyBundleResponse(
            bundle.IdentityPublicKey,
            bundle.SignedPrekey,
            bundle.SignedPrekeySignature,
            bundle.SignedPrekeyId,
            oneTimePrekey);
    }

    public async Task<PrekeyCountResponse> GetPrekeyCountAsync(Guid userId, CancellationToken cancellationToken) =>
        new(await prekeys.CountUnconsumedAsync(userId, cancellationToken));
}
