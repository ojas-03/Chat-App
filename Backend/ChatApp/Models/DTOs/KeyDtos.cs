using System.ComponentModel.DataAnnotations;
using ChatApp.Common;

namespace ChatApp.Models.DTOs;

public sealed record UploadPrekeyBundleRequest(
    [Required, StringLength(ValidationLimits.PublicKeyMaxLength)] string IdentityPublicKey,
    [Required, StringLength(ValidationLimits.PublicKeyMaxLength)] string SignedPrekey,
    [Required, StringLength(ValidationLimits.PublicKeyMaxLength)] string SignedPrekeySignature,
    [Range(0, int.MaxValue)] int SignedPrekeyId,
    [Required, MaxLength(ValidationLimits.MaxOneTimePrekeysPerUpload)] IReadOnlyList<OneTimePrekeyDto> OneTimePrekeys);

public sealed record OneTimePrekeyDto(
    [Range(0, int.MaxValue)] int KeyId,
    [Required, StringLength(ValidationLimits.PublicKeyMaxLength)] string PublicKey);

public sealed record PrekeyBundleResponse(
    string IdentityPublicKey,
    string SignedPrekey,
    string SignedPrekeySignature,
    int SignedPrekeyId,
    OneTimePrekeyDto? OneTimePrekey);

public sealed record PrekeyCountResponse(int RemainingCount);
