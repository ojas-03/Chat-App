using Orvyx.Common;
using Orvyx.Models.DTOs;
using Orvyx.Services.Interfaces;
using Orvyx.Startup;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace Orvyx.Controllers;

[Authorize]
[ApiController]
[Route("api/keys")]
[Produces("application/json")]
public sealed class KeysController(IKeyService keyService) : ControllerBase
{
    /// <summary>Publishes the caller's identity key, signed prekey and a batch of one-time prekeys.</summary>
    [HttpPost("bundle")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<IActionResult> UploadBundle(UploadPrekeyBundleRequest request, CancellationToken cancellationToken)
    {
        await keyService.UploadBundleAsync(User.GetUserId(), request, cancellationToken);
        return NoContent();
    }

    /// <summary>Retires the caller's bundle if its identity fingerprint matches (sign-out). Always 204.</summary>
    [HttpDelete("bundle")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    public async Task<IActionResult> RetireBundle([FromQuery] string? fingerprint, CancellationToken cancellationToken)
    {
        if (string.IsNullOrWhiteSpace(fingerprint))
            throw new BadRequestException("A fingerprint is required.");

        await keyService.RetireBundleAsync(User.GetUserId(), fingerprint, cancellationToken);
        return NoContent();
    }

    /// <summary>Fetches a user's bundle to start an X3DH session. Consumes one of their one-time prekeys.</summary>
    [HttpGet("bundle/{userId:guid}")]
    [EnableRateLimiting(RateLimitPolicies.PrekeyFetch)]
    [ProducesResponseType<PrekeyBundleResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public Task<PrekeyBundleResponse> FetchBundle(Guid userId, CancellationToken cancellationToken) =>
        keyService.FetchBundleAsync(userId, cancellationToken);

    /// <summary>Unused one-time prekeys left for the caller. Replenish when it runs low.</summary>
    [HttpGet("prekey-count")]
    [ProducesResponseType<PrekeyCountResponse>(StatusCodes.Status200OK)]
    public Task<PrekeyCountResponse> GetPrekeyCount(CancellationToken cancellationToken) =>
        keyService.GetPrekeyCountAsync(User.GetUserId(), cancellationToken);
}
