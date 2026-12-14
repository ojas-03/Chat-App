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
[Route("api/messages/resend-requests")]
[Produces("application/json")]
[EnableRateLimiting(RateLimitPolicies.Resend)]
public sealed class ResendRequestsController(IResendService resendService) : ControllerBase
{
    /// <summary>Asks the senders to resend messages you could not decrypt (up to 100 ids; 500 open requests at a time).</summary>
    [HttpPost]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ValidationProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Request(CreateResendRequestsRequest request, CancellationToken cancellationToken)
    {
        await resendService.RequestAsync(User.GetUserId(), request.MessageIds, cancellationToken);
        return NoContent();
    }

    /// <summary>Requests you should fulfil (as sender) and your own requests that cannot be fulfilled.</summary>
    [HttpGet]
    [ProducesResponseType<ResendRequestsResponse>(StatusCodes.Status200OK)]
    public Task<ResendRequestsResponse> Get(CancellationToken cancellationToken) =>
        resendService.GetAsync(User.GetUserId(), cancellationToken);

    /// <summary>The sender cannot provide the message any more.</summary>
    [HttpPost("{messageId:guid}/unavailable")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> MarkUnavailable(Guid messageId, CancellationToken cancellationToken)
    {
        await resendService.MarkUnavailableAsync(User.GetUserId(), messageId, cancellationToken);
        return NoContent();
    }

    /// <summary>Removes a request. Allowed for its sender and requester.</summary>
    [HttpDelete("{messageId:guid}")]
    [ProducesResponseType(StatusCodes.Status204NoContent)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> Delete(Guid messageId, CancellationToken cancellationToken)
    {
        await resendService.DeleteAsync(User.GetUserId(), messageId, cancellationToken);
        return NoContent();
    }
}
