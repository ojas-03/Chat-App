using System.ComponentModel.DataAnnotations;
using Orvyx.Common;

namespace Orvyx.Models.DTOs;

public sealed record CreateResendRequestsRequest(
    [Required, MinLength(1), MaxLength(ValidationLimits.MaxResendBatchSize)] IReadOnlyList<Guid> MessageIds);

public sealed record ResendRequestDto(Guid MessageId, Guid RequesterId);

/// <summary>ToFulfil: requests the caller (as sender) should answer. Unavailable: messages the caller asked for that cannot be resent.</summary>
public sealed record ResendRequestsResponse(IReadOnlyList<ResendRequestDto> ToFulfil, IReadOnlyList<Guid> Unavailable);
